
## 2026-12-11 — EPUB documents accepted [ses_db478bf82ffeRe3iYxHBXhrnXd]

Problem: a 353 kB `.epub` uploaded to a topic never reached the session. Cause was
`handleDocumentMessage` handling only `text/*` and `application/pdf`; every other
document hit `logger.debug("Unsupported document MIME type ...")` and was dropped
before download. Nothing to do with the 20 MB Bot API cap.

Fix: `isEpubDocument()` (mime `application/epub+zip` or `.epub` extension, since
clients sometimes send `application/octet-stream`); the file is downloaded, copied
by `persistDownloadedFile()` to `~/.local/share/opencode/attachments/<stamp>-<name>`,
and the prompt carries the absolute path with an explicit "read it from that path".
Temp file cleanup unchanged. `persistFile` is injectable on `DocumentHandlerDeps`.

Tests: `tests/bot/handlers/document.test.ts` — 15 pass (2 new).
Deploy: `npm run build` done; `scripts/restart-bot-safely.sh --settle 60` left running
in the background (this session was active, so it waits for idle). Log:
`tmp/bot-restart.log`. After restart the book must be re-sent — the dropped upload
was never stored.

## 2026-12-14 — videos no longer silently dropped [ses_d89e6bcd0ffewTbSGvEc3RvGVs]

Problem: Gee sent an example video to topic 2460 (GunBot — Marina) with a caption and got no reply.
Cause: the bot had handlers for voice/audio/photo/document/text but none for
`message:video` (nor animation/video_note), so grammY dropped the update with no log.

Fix: new `src/bot/handlers/video.ts` (`handleVideoMessage`) — downloads the video with
`downloadTelegramFile`, persists it via `persistDownloadedFile()` to
`~/.local/share/opencode/attachments/<stamp>-<name>`, and sends the absolute path +
caption to the session (same route as EPUB; temp file cleaned up). Registered on
`message:video`, `message:animation`, `message:video_note` in `src/bot/index.ts`.

Tests: `tests/bot/handlers/video.test.ts` (4 pass). `npm run build` ok.
The lost example video was never stored — it must be re-sent after the bot restart.

## 2026-12-14 — /abort could be blocked by Telegram flood control [ses_d89985038ffewUpAvvUIPk2TwJ]

Gee's /abort attempts in the group did nothing (logs 16:12:26–16:13:37): `abortCurrentOperation` awaited `ctx.reply(stop.in_progress)` BEFORE calling `opencodeClient.session.abort`. Under flood control the sendMessage 429 (`retry after 26–31`) rejected the handler (`[Abort] Unexpected error: GrammyError 429`), so the server abort was never sent; the catch's `ctx.reply(stop.error)` hit the same 429 and blocked the update loop.

Fix in `src/bot/commands/abort.ts`: clear local state, call `session.abort` immediately (5 s timeout), then report status in the background (`notifySafely` / `reportStoppedSession`); no Telegram call can delay or cancel the abort, and the handler returns without waiting for the rate-limited reply. Removed the two-message in_progress/edit flow (one final reply). Also moved the rate limiter transformer to be outermost in `src/bot/index.ts` so each retry gets a fresh 30 s timeout signal (previously the outer timeout aborted retries whose wait exceeded 30 s).

Tests: `tests/bot/commands/stop.test.ts` 5 pass (two new: stalled reply cannot block abort; rejected/429 reply still aborts). Full suite 685 pass, 3 pre-existing `bot/commands/new` failures. Built and restarted with `scripts/restart-bot-safely.sh --force --settle 0` (mandala sessions were continuously busy; PID 1573506).

## 2026-12-20 — failed prompts are kept and retryable [ses_d7bbe8c02ffeLVd7LcbvD4f4EW]

Gee's 18-minute voice note in topic 12533 (2026-12-17) was transcribed and posted in the
topic, but promptAsync returned `UnexpectedStatus: 500`. Root cause was in OpenCode v2:
`Prompt.Base64` validated with a `(?:...)*` regexp that overflows V8's regexp stack on a
7.4 MB base64 attachment; schema validation failed and the server returned 500. Fixed in
opencode-v2 (character scan instead of regexp, `packages/schema/src/prompt.ts`).

Bot side: when prompt submission fails for anything except a missing session, the exact
prompt payload (text + attachments, including the voice recording) is stored in memory for
30 minutes (`src/bot/failed-prompt-store.ts`) and the error message gets a
"🔁 Retry delivery" button (`rp:<token>`, handled in `src/bot/handlers/prompt-retry.ts`)
that resubmits the same payload. No need to resend a voice note because delivery failed.
Tests: `tests/bot/handlers/prompt.test.ts` 8 pass (2 new).
