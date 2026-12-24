import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Bot, Context } from "grammy";
import { getRuntimePaths } from "../runtime/paths.js";
import { opencodeClient } from "../opencode/client.js";
import { getProjects } from "../project/manager.js";
import {
  getGroupChatIdsForSessionDirectory,
  getGroupProjectForSessionDirectory,
  type ProjectInfo,
} from "../settings/manager.js";
import { createScopeKeyFromParams, SCOPE_CONTEXT } from "./scope.js";
import { openSessionInNewTopic, type SessionTopicResult } from "./utils/session-topic.js";
import { logger } from "../utils/logger.js";

const CONTROL_SOCKET_FILE = "control.sock";

export function getControlSocketPath(): string {
  return path.join(getRuntimePaths().runDirPath, CONTROL_SOCKET_FILE);
}

interface ControlRequest {
  action?: unknown;
  sessionID?: unknown;
  chat?: unknown;
  title?: unknown;
}

interface ControlResponse {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface ControlServerDeps {
  getBot: () => Bot<Context> | null;
  ensureEventSubscription: (directory: string) => Promise<void>;
}

function normalizeProject(project: {
  id: string;
  worktree: string;
  name?: string;
}): ProjectInfo {
  return { id: project.id, worktree: project.worktree, name: project.name };
}

function directoryInsideWorktree(directory: string, worktree: string): boolean {
  const d = directory.trim().replace(/[\\/]+$/g, "") || "/";
  const w = worktree.trim().replace(/[\\/]+$/g, "") || "/";
  return d === w || d.startsWith(w === "/" ? "/" : `${w}/`);
}

async function resolveSessionProject(directory: string): Promise<ProjectInfo | undefined> {
  try {
    const projects = await getProjects();
    const matches = projects
      .filter((project) => project.worktree && directoryInsideWorktree(directory, project.worktree))
      .sort((left, right) => right.worktree.length - left.worktree.length);
    const found = matches[0];
    return found ? normalizeProject(found) : undefined;
  } catch (error) {
    logger.debug("[ControlServer] Failed to resolve project from API", { directory, error });
    return undefined;
  }
}

async function handleSessionTopic(
  request: ControlRequest,
  deps: ControlServerDeps,
): Promise<ControlResponse> {
  const sessionID = typeof request.sessionID === "string" ? request.sessionID.trim() : "";
  if (!sessionID) {
    return { ok: false, error: "sessionID is required" };
  }
  const bot = deps.getBot();
  if (!bot) {
    return { ok: false, error: "Telegram bot is not ready yet" };
  }

  const { data: session, error } = await opencodeClient.session.get({ sessionID });
  if (error || !session) {
    return { ok: false, error: `Session not found: ${sessionID}` };
  }
  const directory = session.directory;
  if (!directory) {
    return { ok: false, error: `Session has no directory: ${sessionID}` };
  }

  let targetChatId: number;
  const rawChat = typeof request.chat === "string" || typeof request.chat === "number" ? request.chat : undefined;
  if (rawChat !== undefined && String(rawChat).trim().length > 0) {
    const parsed = Number(rawChat);
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: `Invalid chat id: ${String(rawChat)}` };
    }
    targetChatId = parsed;
  } else {
    const candidates = getGroupChatIdsForSessionDirectory(directory);
    if (candidates.length === 0) {
      return {
        ok: false,
        error: `No Telegram group in settings is bound to a project containing ${directory}. Pass chat=<group id>.`,
      };
    }
    if (candidates.length > 1) {
      return {
        ok: false,
        error: `Multiple Telegram groups match ${directory}: ${candidates.join(", ")}. Pass chat=<group id>.`,
      };
    }
    targetChatId = candidates[0];
  }

  const project =
    getGroupProjectForSessionDirectory(targetChatId, directory) ??
    (await resolveSessionProject(directory)) ??
    {
      id: `dir_${directory}`,
      worktree: directory,
      name: directory,
    };

  const title = typeof request.title === "string" ? request.title : undefined;
  const sourceScopeKey = createScopeKeyFromParams({
    chatId: targetChatId,
    context: SCOPE_CONTEXT.GROUP_GENERAL,
  });
  const result: SessionTopicResult = await openSessionInNewTopic({
    api: bot.api,
    chatId: targetChatId,
    session: { id: session.id, title: session.title, directory },
    project,
    sourceScopeKey,
    topicTitle: title,
    ensureEventSubscription: deps.ensureEventSubscription,
  });

  logger.info("[ControlServer] Session topic requested", {
    sessionID,
    chatId: result.chatId,
    threadId: result.threadId,
    created: result.created,
    sessionTitle: session.title,
  });

  return {
    ok: true,
    sessionID,
    sessionTitle: session.title,
    directory,
    project: project.worktree,
    ...result,
  };
}

async function handleControlRequest(
  request: ControlRequest,
  deps: ControlServerDeps,
): Promise<ControlResponse> {
  const action = typeof request.action === "string" ? request.action : "";
  if (action === "ping") {
    return { ok: true, service: "opencode-telegram-group-topics-bot" };
  }
  if (action === "session_topic") {
    return await handleSessionTopic(request, deps);
  }
  return { ok: false, error: `Unknown control action: ${action || "(empty)"}` };
}

let controlServer: net.Server | null = null;

export async function startControlServer(deps: ControlServerDeps): Promise<void> {
  if (controlServer) {
    return;
  }
  const socketPath = getControlSocketPath();
  await fs.promises.mkdir(path.dirname(socketPath), { recursive: true });
  await fs.promises.rm(socketPath, { force: true });

  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    let handled = false;

    const respond = (response: ControlResponse) => {
      if (handled) {
        return;
      }
      handled = true;
      socket.end(`${JSON.stringify(response)}\n`);
    };

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        if (buffer.length > 1024 * 1024) {
          respond({ ok: false, error: "Control request too large" });
        }
        return;
      }
      const line = buffer.slice(0, newline).trim();
      if (!line) {
        respond({ ok: false, error: "Empty control request" });
        return;
      }
      let request: ControlRequest;
      try {
        request = JSON.parse(line) as ControlRequest;
      } catch {
        respond({ ok: false, error: "Invalid JSON control request" });
        return;
      }
      handleControlRequest(request, deps)
        .then(respond)
        .catch((error) => {
          logger.error("[ControlServer] Control action failed", error);
          respond({ ok: false, error: error instanceof Error ? error.message : String(error) });
        });
    });
    socket.on("error", (error) => {
      logger.debug("[ControlServer] Socket error", { error });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    fs.chmodSync(socketPath, 0o600);
  } catch {
    // best-effort file mode
  }
  server.on("error", (error) => {
    logger.error("[ControlServer] Server error", error);
  });
  controlServer = server;
  logger.info(`[ControlServer] Listening on ${socketPath}`);
}

export function stopControlServer(): void {
  if (!controlServer) {
    return;
  }
  controlServer.close();
  controlServer = null;
  try {
    fs.rmSync(getControlSocketPath(), { force: true });
  } catch {
    // ignore cleanup errors
  }
}
