import { randomBytes } from "node:crypto";

/** How long a failed prompt can be retried without recreating it. */
export const FAILED_PROMPT_TTL_MS = 30 * 60 * 1000;

const MAX_FAILED_PROMPTS = 50;

interface FailedPromptEntry {
  scopeKey: string;
  retry: () => void;
  expiresAt: number;
}

const failedPrompts = new Map<string, FailedPromptEntry>();

function pruneFailedPrompts(now: number): void {
  for (const [token, entry] of failedPrompts) {
    if (entry.expiresAt <= now) {
      failedPrompts.delete(token);
    }
  }
}

/**
 * Keeps a prompt that OpenCode refused to accept so the user can retry the
 * exact same payload (transcript + attachments) from a button instead of
 * having to recreate or resend the original message.
 */
export function stashFailedPrompt(scopeKey: string, retry: () => void): string {
  const now = Date.now();
  pruneFailedPrompts(now);
  while (failedPrompts.size >= MAX_FAILED_PROMPTS) {
    const oldest = failedPrompts.keys().next().value;
    if (!oldest) {
      break;
    }
    failedPrompts.delete(oldest);
  }

  const token = randomBytes(6).toString("hex");
  failedPrompts.set(token, { scopeKey, retry, expiresAt: now + FAILED_PROMPT_TTL_MS });
  return token;
}

/** Takes (and removes) a stored retry for this scope. */
export function takeFailedPrompt(token: string, scopeKey: string): (() => void) | null {
  pruneFailedPrompts(Date.now());
  const entry = failedPrompts.get(token);
  if (!entry || entry.scopeKey !== scopeKey) {
    return null;
  }
  failedPrompts.delete(token);
  return entry.retry;
}

export function clearFailedPromptsForTests(): void {
  failedPrompts.clear();
}
