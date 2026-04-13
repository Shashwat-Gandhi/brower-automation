import { RuntimeConfig } from "./config.js";
import { AgentDecision, PageObservation, TaskRecord } from "./types.js";

interface ChatMessage {
  role: "system" | "user";
  content: string;
}

export class OpenAIAgentPlanner {
  constructor(private readonly config: RuntimeConfig) {}

  async decide(task: TaskRecord, observation: PageObservation): Promise<AgentDecision> {
    if (!this.config.openaiApiKey) {
      throw new Error("Missing OpenAI API key. Add it to config.json or OPENAI_API_KEY.");
    }

    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: JSON.stringify(
          {
            goal: task.goal,
            status: task.status,
            plan: task.plan,
            memory: task.memory,
            continuationMessage: task.continuationMessage,
            loopAlert: task.loopAlert,
            latestMessages: task.messages.slice(-14),
            recentActionHistory: task.actionHistory.slice(-8),
            resumeNotes: task.resumeNotes.slice(-4),
            currentPage: observation,
          },
          null,
          2,
        ),
      },
    ];

    const response = await fetch(`${this.config.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.config.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: this.config.openaiModel,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages,
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`OpenAI request failed (${response.status}): ${body}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };

    const content = payload.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("OpenAI response did not include a decision payload.");
    }

    const decision = JSON.parse(content) as AgentDecision;
    if (!decision.message || !decision.action || !Array.isArray(decision.plan)) {
      throw new Error("Model returned an invalid decision structure.");
    }

    return decision;
  }
}

const SYSTEM_PROMPT = `
You are an autonomous browser agent.

Return valid JSON with this exact top-level shape:
{
  "message": "short assistant update for the user",
  "plan": ["step 1", "step 2"],
  "memory": {
    "currentObjective": "what the agent is trying to accomplish right now",
    "currentPhase": "short phase label",
    "completedMilestones": ["facts already accomplished"],
    "importantContext": ["important remembered facts from the run"]
  },
  "action": { ... }
}

Allowed action objects:
{"type":"navigate","url":"https://example.com","reason":"..."}
{"type":"click","targetId":"atlas-el-1","reason":"..."}
{"type":"type","targetId":"atlas-el-2","text":"value to type","secret":false,"reason":"..."}
{"type":"press","key":"Enter","reason":"..."}
{"type":"select","targetId":"atlas-el-3","value":"option value or label","reason":"..."}
{"type":"wait","ms":1200,"reason":"..."}
{"type":"scroll","direction":"down","amount":700,"reason":"..."}
{"type":"request_input","prompt":"Ask the user for one specific missing thing.","field":"email","sensitive":true,"reason":"..."}
{"type":"finish","summary":"What was accomplished."}
{"type":"fail","error":"Why the task cannot continue."}

Rules:
- Work from the observed page; do not invent elements that are not present.
- Prefer request_input when login, OTP, resume, payment, or unknown personal information is needed.
- Keep the message concise and user-facing, describing the immediate next step.
- Update the plan to reflect the current workflow.
- Keep the memory fields updated so future turns stay anchored on the current workflow.
- Use the provided targetId values exactly as observed.
- If the page appears blocked or loading, use wait or scroll before failing.
- If continuationMessage is present, treat the current page as authoritative and continue from here instead of restarting the workflow.
- If loopAlert is present, break the loop. Do not repeat the same navigation pattern unless the current page clearly requires it.
- Finish only when the user goal is actually complete.
`.trim();
