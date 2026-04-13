import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

interface FileConfig {
  openai?: {
    apiKey?: string;
    model?: string;
    baseUrl?: string;
  };
  browser?: {
    mode?: "chromium" | "chrome" | "cdp";
    headless?: boolean;
    slowMo?: number;
    keepOpen?: boolean;
    userDataDir?: string;
    cdpUrl?: string;
    typingDelayMinMs?: number;
    typingDelayMaxMs?: number;
    actionDelayMinMs?: number;
    actionDelayMaxMs?: number;
    thinkDelayMinMs?: number;
    thinkDelayMaxMs?: number;
    scrollStepMinPx?: number;
    scrollStepMaxPx?: number;
    maxActionRetries?: number;
  };
}

export interface RuntimeConfig {
  openaiApiKey: string;
  openaiModel: string;
  openaiBaseUrl: string;
  browserMode: "chromium" | "chrome" | "cdp";
  headless: boolean;
  slowMo: number;
  keepOpen: boolean;
  userDataDir: string;
  cdpUrl: string;
  typingDelayMinMs: number;
  typingDelayMaxMs: number;
  actionDelayMinMs: number;
  actionDelayMaxMs: number;
  thinkDelayMinMs: number;
  thinkDelayMaxMs: number;
  scrollStepMinPx: number;
  scrollStepMaxPx: number;
  maxActionRetries: number;
}

function readConfigFile(): FileConfig {
  const configPath = path.join(process.cwd(), "config.json");
  if (!existsSync(configPath)) {
    return {};
  }

  const raw = readFileSync(configPath, "utf8");
  return JSON.parse(raw) as FileConfig;
}

export function loadConfig(): RuntimeConfig {
  const file = readConfigFile();

  return {
    openaiApiKey: process.env.OPENAI_API_KEY ?? file.openai?.apiKey ?? "",
    openaiModel: process.env.OPENAI_MODEL ?? file.openai?.model ?? "gpt-4.1-mini",
    openaiBaseUrl: process.env.OPENAI_BASE_URL ?? file.openai?.baseUrl ?? "https://api.openai.com/v1",
    browserMode: (process.env.BROWSER_MODE as RuntimeConfig["browserMode"] | undefined) ?? file.browser?.mode ?? "chrome",
    headless: process.env.HEADLESS ? process.env.HEADLESS === "true" : file.browser?.headless ?? false,
    slowMo: process.env.SLOW_MO ? Number(process.env.SLOW_MO) : file.browser?.slowMo ?? 250,
    keepOpen: process.env.KEEP_BROWSER_OPEN ? process.env.KEEP_BROWSER_OPEN === "true" : file.browser?.keepOpen ?? true,
    userDataDir: process.env.BROWSER_USER_DATA_DIR ?? file.browser?.userDataDir ?? path.join(process.cwd(), ".chrome-agent-profile"),
    cdpUrl: process.env.BROWSER_CDP_URL ?? file.browser?.cdpUrl ?? "http://127.0.0.1:9222",
    typingDelayMinMs: process.env.TYPING_DELAY_MIN_MS ? Number(process.env.TYPING_DELAY_MIN_MS) : file.browser?.typingDelayMinMs ?? 45,
    typingDelayMaxMs: process.env.TYPING_DELAY_MAX_MS ? Number(process.env.TYPING_DELAY_MAX_MS) : file.browser?.typingDelayMaxMs ?? 140,
    actionDelayMinMs: process.env.ACTION_DELAY_MIN_MS ? Number(process.env.ACTION_DELAY_MIN_MS) : file.browser?.actionDelayMinMs ?? 180,
    actionDelayMaxMs: process.env.ACTION_DELAY_MAX_MS ? Number(process.env.ACTION_DELAY_MAX_MS) : file.browser?.actionDelayMaxMs ?? 700,
    thinkDelayMinMs: process.env.THINK_DELAY_MIN_MS ? Number(process.env.THINK_DELAY_MIN_MS) : file.browser?.thinkDelayMinMs ?? 500,
    thinkDelayMaxMs: process.env.THINK_DELAY_MAX_MS ? Number(process.env.THINK_DELAY_MAX_MS) : file.browser?.thinkDelayMaxMs ?? 1600,
    scrollStepMinPx: process.env.SCROLL_STEP_MIN_PX ? Number(process.env.SCROLL_STEP_MIN_PX) : file.browser?.scrollStepMinPx ?? 280,
    scrollStepMaxPx: process.env.SCROLL_STEP_MAX_PX ? Number(process.env.SCROLL_STEP_MAX_PX) : file.browser?.scrollStepMaxPx ?? 760,
    maxActionRetries: process.env.MAX_ACTION_RETRIES ? Number(process.env.MAX_ACTION_RETRIES) : file.browser?.maxActionRetries ?? 2,
  };
}
