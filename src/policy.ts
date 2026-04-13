import { AgentAction } from "./types.js";

const HIGH_RISK_TEXT = [/submit/i, /confirm/i, /purchase/i, /pay/i, /delete/i];

export function validateUrl(url: string): { ok: boolean; reason?: string } {
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return { ok: false, reason: "Only http and https URLs are allowed." };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "The agent tried to navigate to an invalid URL." };
  }
}

export function shouldPauseForConfirmation(action: AgentAction, targetText: string): string | null {
  if (action.type !== "click") {
    return null;
  }

  if (HIGH_RISK_TEXT.some((pattern) => pattern.test(targetText))) {
    return `The next click looks high-risk (${targetText}). Reply "yes" to continue or give a correction.`;
  }

  return null;
}
