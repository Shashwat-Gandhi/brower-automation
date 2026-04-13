import express from "express";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { AgentEngine } from "./engine.js";
import { buildSeedPlan } from "./planner.js";
import { TaskStore } from "./store.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveRootDir(): string {
  const candidates = [
    process.cwd(),
    path.join(__dirname, ".."),
    path.join(__dirname, "..", ".."),
  ];

  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "public", "index.html"))) {
      return candidate;
    }
  }

  return process.cwd();
}

const createTaskSchema = z.object({
  goal: z.string().min(3),
  startTabId: z.string().optional(),
});

const respondSchema = z.object({
  text: z.string().min(1),
});

const resumeSchema = z.object({
  note: z.string().optional(),
});

const config = loadConfig();
const rootDir = resolveRootDir();
const store = new TaskStore();
const engine = new AgentEngine(store, config);

const app = express();
app.use(express.json());
app.use(express.static(path.join(rootDir, "public")));
app.use("/artifacts", express.static(path.join(rootDir, "artifacts")));

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "browser-agent",
    hasOpenAIKey: Boolean(config.openaiApiKey),
    model: config.openaiModel,
    browserMode: config.browserMode,
  });
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(rootDir, "public", "index.html"));
});

app.get("/config", (_req, res) => {
  res.json({
    hasOpenAIKey: Boolean(config.openaiApiKey),
    model: config.openaiModel,
    browserMode: config.browserMode,
    headless: config.headless,
    slowMo: config.slowMo,
    keepOpen: config.keepOpen,
  });
});

app.get("/browser/tabs", async (_req, res) => {
  if (config.browserMode !== "cdp") {
    return res.json([]);
  }

  try {
    const tabs = await engine.listOpenTabs();
    return res.json(tabs);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to list browser tabs.";
    return res.status(500).json({ error: message });
  }
});

app.post("/tasks", (req, res) => {
  const parsed = createTaskSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const task = store.create(parsed.data.goal, buildSeedPlan(parsed.data.goal), parsed.data.startTabId);
  engine.run(task.id);
  return res.status(202).json({ taskId: task.id, status: task.status });
});

app.get("/tasks", (_req, res) => {
  res.json(store.all());
});

app.get("/tasks/:taskId", (req, res) => {
  const task = store.get(req.params.taskId);
  if (!task) {
    return res.status(404).json({ error: "Task not found." });
  }

  return res.json(task);
});

app.get("/tasks/:taskId/live/stream", (req, res) => {
  const task = store.get(req.params.taskId);
  if (!task) {
    return res.status(404).json({ error: "Task not found." });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });

  const sendFrame = (frame: { mimeType: string; base64: string; at: string }) => {
    res.write(`event: frame\n`);
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  };

  const latest = engine.getLiveFrame(task.id);
  if (latest) {
    sendFrame(latest);
  }

  const unsubscribe = engine.subscribeToLiveFrames(task.id, sendFrame);
  const heartbeat = setInterval(() => {
    res.write(`event: ping\ndata: {}\n\n`);
  }, 15000);

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
});

app.post("/tasks/:taskId/respond", (req, res) => {
  const task = store.get(req.params.taskId);
  if (!task) {
    return res.status(404).json({ error: "Task not found." });
  }

  const parsed = respondSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const resolved = store.resolveInput(task.id, parsed.data.text);
  if (!resolved) {
    store.appendMessage(task.id, "user", parsed.data.text);
  }

  if (task.status === "WAITING_FOR_INPUT") {
    store.setStatus(task.id, "RUNNING");
  }

  return res.json({ ok: true });
});

app.post("/tasks/:taskId/takeover/start", (req, res) => {
  const task = store.get(req.params.taskId);
  if (!task) {
    return res.status(404).json({ error: "Task not found." });
  }

  if (!["RUNNING", "WAITING_FOR_INPUT", "RESUMING"].includes(task.status)) {
    return res.status(409).json({ error: `Task status ${task.status} cannot enter takeover.` });
  }

  store.setStatus(task.id, "TAKEOVER");
  store.log(task.id, "warn", "Manual takeover started.");
  return res.json({ ok: true });
});

app.post("/tasks/:taskId/takeover/end", (req, res) => {
  const task = store.get(req.params.taskId);
  if (!task) {
    return res.status(404).json({ error: "Task not found." });
  }

  const parsed = resumeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  if (parsed.data.note?.trim()) {
    store.addResumeNote(task.id, parsed.data.note.trim());
    store.log(task.id, "info", `Resume note captured: ${parsed.data.note.trim()}`);
  }

  if (task.status === "TAKEOVER") {
    store.resolveResume(task.id);
    store.setStatus(task.id, "RUNNING");
  }

  return res.json({ ok: true });
});

app.post("/tasks/:taskId/cancel", (req, res) => {
  const task = store.get(req.params.taskId);
  if (!task) {
    return res.status(404).json({ error: "Task not found." });
  }

  store.setStatus(task.id, "CANCELLED");
  store.log(task.id, "warn", "Task cancelled by user.");
  return res.json({ ok: true });
});

const port = Number(process.env.PORT ?? 8080);
app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`Agent API listening on http://localhost:${port}`);
});
