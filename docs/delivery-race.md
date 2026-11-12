# The turn-boundary delivery race

Symptom (reported by Gee, 2026-11-12): a Telegram message sent at the same moment
as the final answer of a turn arrives can appear to be ignored — the answer that
comes back answers the *previous* message, and the new one is not answered.

This note records what the code actually guarantees, where the single-slot
assumption breaks, and the fix to make when we decide to take it on. It is a
diagnosis, not an implemented change: the change touches the delivery state
machine and needs its own session.

## What is safe

- **Server side.** `Session.prompt` publishes a durable `session.inbox.enqueued`
  row before the advisory `SessionExecution.wake`, and `SessionRunCoordinator`
  keeps a doorbell (`pendingWake`) that survives the last drain:
  `settle()` starts a successor execution when a wake was recorded after the
  loop's last eligibility check. A prompt admitted during a run is delivered as a
  steer at the next safe step boundary, and one admitted during settlement starts
  a fresh execution. `packages/core/test/session-prompt.test.ts` covers the queued
  and mid-run cases.
- **Bot side, prompt admission.** `src/bot/handlers/prompt.ts` submits
  fire-and-forget (`session.promptAsync`) with no busy gate, by design (Tessera
  note `01a08ae1-f018-b5d2-91e2-0c29377fa2a2`). The bot does not drop the prompt
  because it thinks a turn is running.

## Where the assumption breaks

`SessionOutputCoordinator` (`src/bot/session-output-coordinator.ts`) tracks
delivery **per session**, with one slot each:

- `pendingAssistantCompletions: Map<sessionId, {text, version}>` — the text of the
  last assistant completion;
- `pendingFinalDeliveries: Set<sessionId>` plus one settle timer per session;
- `activityVersions: Map<sessionId, number>` — bumped by any visible activity.

Two inputs drive it: `assistant_complete` (text of a finished assistant message)
and `session_idle` (settle timer → `runFinalDelivery`). Both are keyed only by
`sessionId`, so they cannot tell **which turn** they belong to.

### Interleaving that loses the new message

1. Turn N's assistant message completes → `trackAssistantCompletion` stores its
   text.
2. The user sends a message. `prepareSessionForPrompt` →
   `flushPendingFinalDelivery` delivers turn N's answer and
   `runFinalDelivery` **deletes `pendingAssistantCompletions`** for the session.
3. `submitPromptRequest` → `assistantRunState.startRun` starts turn N+1 and
   `setActivePromptResponseMode` sets its response mode.
4. Turn N's `session_idle` is still in the SSE queue (or arrives now). It calls
   `scheduleFinalDelivery`, the timer fires, and `runFinalDelivery` runs with
   `completionSnapshot === null`.
5. `finalizeSessionDelivery` then falls back to
   `loadLastAssistantMessage(sessionId, directory)` — whatever the API says the
   last assistant message is. During turn N+1 that is either turn N's answer
   (already delivered → duplicate, and it *looks like* the reply to the new
   message) or turn N+1's partial text (delivered early, then re-delivered at its
   own idle).
6. `deliverAssistantCompletion` calls `assistantRunState.finishRun(sessionId, …)`,
   so turn N+1 loses its run state (footer, elapsed time, model attribution)
   while it is still running. `runFinalDelivery` then clears
   `pendingFinalDeliveries`, `activityVersions` and
   `pendingAssistantCompletions` and calls `onFinalDeliveryCommitted`, which
   seals turn N+1's live message.

So the failure is not "the prompt was dropped" — it is **the wrong completion
being delivered in the right slot**, plus the newer turn being marked finished
early. From the outside that reads exactly as "my message was ignored".

`clearPromptResponseMode(sessionId)` in `deliverAssistantCompletion` and in
`finalizeSessionDelivery`'s error paths has the same shape: it kills the *current*
run's response mode, whichever turn that is.

## Fix shape (when we take it)

1. **Key delivery by assistant message id, not session id.** The SSE events
   already carry `messageId` (`session-output-coordinator.ts` takes it and
   ignores it). Keep a per-session queue of `{messageId, text}` and deliver a
   message once; this removes the `loadLastAssistantMessage` fallback from the
   normal path (keep it only for restart recovery, where there is no queue).
2. **Generation guard.** Bump `promptGeneration[sessionId]` in
   `submitPromptRequest`; capture it when `session_idle` schedules delivery and
   refuse to run a delivery whose generation is stale. This alone stops step 4–6
   of the interleaving without touching the rest.
3. **`finishRun` only for the run that owns the delivered message.** Pass the
   message id into `assistantRunState` and refuse to finish a run that started
   after the delivered message was created.
4. `prepareSessionForPrompt` currently returns `false` when nothing is pending
   and still calls `liveStream.sealCurrentMessage(sessionId, true)`. Sealing a
   message that is still streaming is what makes the early delivery in step 5
   visible as a separate bubble; only seal when a delivery actually happened.

## Not the cause

- The OpenCode server's inbox/coordinator (covered above, tested).
- Transport: the bot's SSE pipeline is ordered per subscription; the race is in
  the bot's own per-session bookkeeping.
