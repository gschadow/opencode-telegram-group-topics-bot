import { getScopeFromKey, SCOPE_CONTEXT } from "../scope.js";
import { getGroupDefaultModel } from "../../settings/manager.js";
import type { ModelInfo } from "../../model/types.js";

/**
 * Preferred model for a NEW session started from this scope.
 *
 * Only Telegram groups carry a pin (topics inherit their group's). It is read
 * exclusively at session creation: once a session exists its model belongs to
 * the session and must not be changed from here.
 *
 * When this returns undefined the server falls back to the project's
 * opencode.json and then the global default.
 */
export function getGroupDefaultModelForScope(scopeKey: string): ModelInfo | undefined {
  const scope = getScopeFromKey(scopeKey);
  if (!scope || scope.context === SCOPE_CONTEXT.DM) {
    return undefined;
  }
  return getGroupDefaultModel(scope.chatId);
}
