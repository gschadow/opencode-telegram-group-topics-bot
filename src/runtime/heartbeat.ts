import fs from "node:fs";
import path from "node:path";
import { getRuntimePaths } from "./paths.js";

/**
 * Functional heartbeat used by the external systemd watchdog.
 *
 * The file contains a single integer: the epoch time (seconds) of the last
 * SUCCESSFUL `getUpdates` call. It is deliberately NOT refreshed by a timer:
 * a timer only proves that the event loop is alive, which is exactly what the
 * old diagnostic heartbeat already showed while the bot was unable to poll
 * Telegram (a hung handler or a blackholed HTTP request leaves the event loop
 * perfectly healthy). An event-loop heartbeat therefore cannot detect the
 * failure mode we actually hit.
 *
 * Consequences:
 *   - Polling loop stalled (hung handler, dead socket) -> file ages -> watchdog
 *     restarts the service.
 *   - Telegram unreachable -> no successful poll -> file ages -> restart (a
 *     restart is cheap and re-establishes the connection).
 *   - Whatever the cause, a bot that cannot receive messages is restarted
 *     instead of sitting there looking "active".
 *
 * Path can be overridden with OPENCODE_TELEGRAM_HEARTBEAT_FILE (the watchdog
 * reads the same path).
 */

const HEARTBEAT_FILE_NAME = "heartbeat";

export function heartbeatFilePath(): string {
  const override = process.env.OPENCODE_TELEGRAM_HEARTBEAT_FILE?.trim();
  if (override) {
    return path.resolve(override);
  }

  return path.join(getRuntimePaths().runDirPath, HEARTBEAT_FILE_NAME);
}

function writeHeartbeat(epochSeconds: number): void {
  try {
    const filePath = heartbeatFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, `${epochSeconds}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    // A heartbeat write failure must never take the bot down. If it keeps
    // failing the file goes stale and the watchdog restarts us, which is the
    // desired fail-safe behaviour anyway.
  }
}

let lastPollAtSeconds = 0;

/** Record that the bot is starting (gives the watchdog a fresh baseline). */
export function heartbeatStarted(): void {
  lastPollAtSeconds = Math.floor(Date.now() / 1000);
  writeHeartbeat(lastPollAtSeconds);
}

/** Record a successful Telegram poll. This is the real liveness signal. */
export function heartbeatPollSucceeded(): void {
  lastPollAtSeconds = Math.floor(Date.now() / 1000);
  writeHeartbeat(lastPollAtSeconds);
}

/** Last successful poll (epoch seconds), 0 if none in this process. */
export function heartbeatLastPollAt(): number {
  return lastPollAtSeconds;
}
