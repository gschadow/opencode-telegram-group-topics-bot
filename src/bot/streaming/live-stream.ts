import {
  buildThinkingMessage,
  hasOnlyThinkingLine,
} from "../utils/thinking-message.js";
import { logger } from "../../utils/logger.js";
import type { TelegramTextFormat } from "../utils/telegram-text.js";
import type { TelegramRenderedPart } from "../../telegram/render/types.js";
import { getTelegramRetryAfterMs } from "../utils/send-with-markdown-fallback.js";
import {
  convertThinkingToTelegramHtml,
  convertToTelegramHtml,
  escapeTelegramHtml,
} from "../utils/markdown-to-telegram-html.js";

function convertEntryToTelegramHtml(entry: StreamEntry, thinkingFinal: boolean): string {
  const text = entry.text.trim();
  if (!text) {
    return "";
  }

  if (entry.kind === "service") {
    if (entry.html) {
      return entry.html;
    }

    return entry.replaceKey === THINKING_PREFIX
      ? convertThinkingToTelegramHtml(text, { expandable: thinkingFinal })
      : escapeTelegramHtml(text);
  }

  return convertToTelegramHtml(text);
}

/**
 * `thinkingFinal` renders reasoning as an `expandable` (collapsed) quote, which
 * is only correct for a message that will never be edited again. Live messages
 * must use the plain quote — see `convertThinkingToTelegramHtml`.
 */
function renderAndConvertEntries(entries: StreamEntry[], thinkingFinal = false): string {
  return entries
    .map((entry) => convertEntryToTelegramHtml(entry, thinkingFinal))
    .filter((part) => part.length > 0)
    .join("\n\n")
    .trim();
}

const DEFAULT_THROTTLE_MS = 1000;
const TELEGRAM_MESSAGE_LIMIT = 4096;
const THINKING_PREFIX = "__thinking__";

interface LiveStreamOptions {
  sendText: (
    sessionId: string,
    text: string,
    format?: TelegramTextFormat,
    includeKeyboard?: boolean,
  ) => Promise<number | null>;
  editText: (
    sessionId: string,
    messageId: number,
    text: string,
    format?: TelegramTextFormat,
    includeKeyboard?: boolean,
    rawFallbackText?: string,
  ) => Promise<void>;
  editRenderedPart?: (
    sessionId: string,
    messageId: number,
    part: TelegramRenderedPart,
    includeKeyboard?: boolean,
  ) => Promise<void>;
  deleteText?: (sessionId: string, messageId: number) => Promise<void>;
  throttleMs?: number;
}

interface AssistantEntry {
  kind: "assistant";
  messageId: string;
  text: string;
  startOffset: number;
  endOffset: number;
}

interface ServiceEntry {
  kind: "service";
  text: string;
  replaceKey?: string;
  /** Pre-rendered Telegram HTML (used verbatim); `text` stays the plain form. */
  html?: string;
}

type StreamEntry = AssistantEntry | ServiceEntry;

interface AssistantState {
  messageId: string | null;
  fullText: string;
  committedLength: number;
  replaySuppressionPrefix: string | null;
  archivedMessageIds: number[];
}

interface ServiceState {
  thinkingText: string | null;
  thinkingCommittedLength: number;
  updates: string[];
}

interface SessionState {
  messageId: number | null;
  lastSentText: string;
  entries: StreamEntry[];
  assistant: AssistantState;
  service: ServiceState;
}

/** Length of a raw fragment once rendered into the Telegram HTML we send. */
type Measure = (rawText: string) => number;

const measureAssistant: Measure = (rawText) => convertToTelegramHtml(rawText).length;
const measurePlainService: Measure = (rawText) => escapeTelegramHtml(rawText).length;
const measureThinking: Measure = (rawText) => convertThinkingToTelegramHtml(rawText).length;

function splitLongText(text: string, limit: number, measure: Measure): [string, string] {
  if (text.length <= limit && measure(text) <= limit) {
    return [text, ""];
  }

  let splitIndex = text.lastIndexOf("\n", limit);
  if (splitIndex <= 0 || splitIndex < Math.floor(limit * 0.5)) {
    splitIndex = limit;
  }

  let prefix = text.slice(0, splitIndex).trimEnd();
  let suffix = text.slice(splitIndex).replace(/^\n+/, "").trimStart();

  // HTML escaping/tag inflation can push the converted length past the raw
  // length. Telegram hard-rejects messages over its limit, and the flush drops
  // content on send failure — so walk back to an earlier newline until the
  // RENDERED prefix actually fits, guaranteeing the rolled message is accepted.
  let guard = 0;
  while (measure(prefix) > limit && guard < 128) {
    const previousNewline = prefix.lastIndexOf("\n");
    if (previousNewline <= 0) {
      break;
    }
    splitIndex = previousNewline;
    prefix = text.slice(0, splitIndex).trimEnd();
    suffix = text.slice(splitIndex).replace(/^\n+/, "").trimStart();
    guard++;
  }

  if (measure(prefix) > limit) {
    // No newline boundary fits (long unbroken run of escaped characters).
    // Binary-search the raw cut whose rendered form stays under the limit.
    let low = 0;
    let high = Math.min(limit, text.length - 1);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (measure(text.slice(0, mid)) <= limit) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    splitIndex = low;
    prefix = text.slice(0, splitIndex).trimEnd();
    suffix = text.slice(splitIndex).replace(/^\n+/, "").trimStart();
  }

  return [prefix, suffix];
}

function getTrimmedRange(
  text: string,
  baseOffset: number,
): { text: string; start: number; end: number } {
  const trimmedStart = text.trimStart();
  if (!trimmedStart) {
    return { text: "", start: baseOffset, end: baseOffset };
  }

  const leadingLength = text.length - trimmedStart.length;
  const trimmed = trimmedStart.trimEnd();
  const trailingLength = trimmedStart.length - trimmed.length;
  const start = baseOffset + leadingLength;
  const end = baseOffset + text.length - trailingLength;
  return {
    text: trimmed,
    start,
    end,
  };
}

function splitAssistantEntry(
  entry: AssistantEntry,
  limit: number,
): [AssistantEntry, AssistantEntry | null] {
  const [prefixSourceText, suffixSourceText] = splitLongText(entry.text, limit, measureAssistant);
  if (!suffixSourceText) {
    return [entry, null];
  }

  const prefixRange = getTrimmedRange(prefixSourceText, entry.startOffset);
  const suffixBaseOffset = entry.endOffset - suffixSourceText.length;
  const suffixRange = getTrimmedRange(suffixSourceText, suffixBaseOffset);

  return [
    {
      kind: "assistant",
      messageId: entry.messageId,
      text: prefixRange.text,
      startOffset: prefixRange.start,
      endOffset: prefixRange.end,
    },
    {
      kind: "assistant",
      messageId: entry.messageId,
      text: suffixRange.text,
      startOffset: suffixRange.start,
      endOffset: suffixRange.end,
    },
  ];
}

function splitServiceEntry(
  entry: ServiceEntry,
  limit: number,
): [ServiceEntry, ServiceEntry | null] {
  if (entry.html) {
    // Pre-rendered HTML cannot be cut without breaking tags; the producer caps
    // the block sizes so it always fits in one message.
    return [entry, null];
  }

  const isThinking = entry.replaceKey === THINKING_PREFIX;
  const [prefixText, suffixText] = splitLongText(
    entry.text,
    limit,
    isThinking ? measureThinking : measurePlainService,
  );
  if (!suffixText) {
    return [entry, null];
  }

  return [
    {
      kind: "service",
      text: prefixText,
      replaceKey: entry.replaceKey,
    },
    {
      kind: "service",
      text: suffixText,
      replaceKey: entry.replaceKey,
    },
  ];
}

function splitEntriesForLimit(entries: StreamEntry[]): {
  sentEntries: StreamEntry[];
  remainingEntries: StreamEntry[];
} {
  const sentEntries: StreamEntry[] = [];

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    // Measure with the final (expandable) rendering: it is the longer form, so a
    // set that fits here also fits when the message is sealed.
    const candidateText = renderAndConvertEntries([...sentEntries, entry], true);
    if (candidateText.length <= TELEGRAM_MESSAGE_LIMIT) {
      sentEntries.push(entry);
      continue;
    }

    if (sentEntries.length > 0) {
      return {
        sentEntries,
        remainingEntries: entries.slice(index),
      };
    }

    const [prefixEntry, suffixEntry] =
      entry.kind === "assistant"
        ? splitAssistantEntry(entry, TELEGRAM_MESSAGE_LIMIT)
        : splitServiceEntry(entry, TELEGRAM_MESSAGE_LIMIT);

    return {
      sentEntries: [prefixEntry],
      remainingEntries: suffixEntry
        ? [suffixEntry, ...entries.slice(index + 1)]
        : entries.slice(index + 1),
    };
  }

  return {
    sentEntries,
    remainingEntries: [],
  };
}

export class LiveStream {
  private readonly sendText;
  private readonly editText;
  private readonly editRenderedPart;
  private readonly deleteText;
  private readonly throttleMs: number;
  private readonly states = new Map<string, SessionState>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sessionTasks = new Map<string, Promise<void>>();

  constructor(options: LiveStreamOptions) {
    this.sendText = options.sendText;
    this.editText = options.editText;
    this.editRenderedPart = options.editRenderedPart;
    this.deleteText = options.deleteText;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  }

  async updateAssistant(
    sessionId: string,
    assistantMessageId: string,
    text: string,
  ): Promise<void> {
    const normalizedText = text.trim();
    if (!sessionId || !assistantMessageId || !normalizedText) {
      return;
    }

    await this.breakAssistantBoundary(sessionId, assistantMessageId);

    this.applyMutation(sessionId, (state) => {
      this.syncAssistantEntry(state, assistantMessageId, normalizedText);
    });
  }

  async completeAssistant(
    sessionId: string,
    assistantMessageId: string,
    text: string,
  ): Promise<void> {
    const normalizedText = text.trim();
    if (!sessionId || !assistantMessageId || !normalizedText) {
      return;
    }

    this.applyMutation(sessionId, (state) => {
      this.syncAssistantEntry(state, assistantMessageId, normalizedText);
      if (state.assistant.messageId === assistantMessageId) {
        state.assistant.fullText = normalizedText;
      }
    });
  }

  async showThinking(sessionId: string, text: string): Promise<void> {
    if (!sessionId || !text.trim()) {
      return;
    }

    const state = this.states.get(sessionId);
    if (state) {
      const hasToolEntry = state.entries.some(
        (e) => e.kind === "service" && e.replaceKey !== THINKING_PREFIX,
      );
      if (hasToolEntry) {
        await this.sealCurrentMessage(sessionId, false, false);
      }
    }

    this.applyMutation(sessionId, (state) => {
      const previous = state.service.thinkingText;
      const next = text.trim();
      // A fresh thinking phase (not a continuation of the current one) must
      // start from a clean commit point, otherwise the delta slice would be
      // stale and could suppress or re-send thinking.
      if (previous === null || !next.startsWith(previous)) {
        state.service.thinkingCommittedLength = 0;
      }
      state.service.thinkingText = next;
      this.syncThinkingEntry(state);
    });
  }

  pushServiceUpdate(sessionId: string, text: string): void {
    const normalizedText = text.trim();
    if (!sessionId || !normalizedText) {
      return;
    }

    this.applyMutation(sessionId, (state) => {
      if (state.service.updates[state.service.updates.length - 1] !== normalizedText) {
        state.service.updates.push(normalizedText);
      }

      state.entries.push({ kind: "service", text: normalizedText });
    });
  }

  replaceServiceByPrefix(sessionId: string, prefix: string, text: string, html?: string): void {
    const normalizedPrefix = prefix.trim();
    if (!sessionId || !normalizedPrefix) {
      return;
    }

    this.applyMutation(sessionId, (state) => {
      const existingEntry = state.entries.find(
        (entry) => entry.kind === "service" && entry.replaceKey === normalizedPrefix,
      );
      state.service.updates = state.service.updates.filter(
        (update) => !update.startsWith(normalizedPrefix) && update !== existingEntry?.text,
      );

      const normalizedText = text.trim();
      const existingIndex = state.entries.findIndex(
        (entry) => entry.kind === "service" && entry.replaceKey === normalizedPrefix,
      );

      if (!normalizedText) {
        if (existingIndex >= 0) {
          state.entries.splice(existingIndex, 1);
        }
        return;
      }

      state.service.updates.push(normalizedText);
      const nextEntry: ServiceEntry = {
        kind: "service",
        text: normalizedText,
        replaceKey: normalizedPrefix,
        html: html?.trim() || undefined,
      };

      if (existingIndex >= 0) {
        state.entries[existingIndex] = nextEntry;
      } else {
        state.entries.push(nextEntry);
      }
    });
  }

  async clearThinkingOnlySession(sessionId: string): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state || !hasOnlyThinkingLine(state.service.thinkingText, state.service.updates)) {
      return;
    }

    this.applyMutation(sessionId, (nextState) => {
      nextState.service.thinkingText = null;
      this.syncThinkingEntry(nextState);
    });
  }

  async sealCurrentMessage(
    sessionId: string,
    resetAssistantState: boolean = false,
    suppressAssistantReplay: boolean = false,
  ): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state) {
      return;
    }

    this.clearTimer(sessionId);
    await this.enqueueTask(sessionId, async () => {
      await this.flushSessionState(sessionId);

      // The message just flushed is about to be sealed, so it gets its final,
      // collapsed thinking rendering while it is still ours to edit. Being the
      // last edit of that message is what makes an expanded blockquote stay
      // expanded (Telegram resets the state on every edit).
      const sealedMessageId = state.messageId;
      if (sealedMessageId !== null) {
        await this.collapseThinkingInMessage(sessionId, sealedMessageId, state.entries);
      }
    });

    const visibleAssistantText = state.entries
      .filter((entry): entry is AssistantEntry => entry.kind === "assistant")
      .map((entry) => entry.text)
      .join("\n\n")
      .trim();

    // Everything rendered so far has just been flushed into the message that
    // is being sealed, so the thinking cursor moves to the end of it. Without
    // this the next thinking update would start from the beginning again and
    // duplicate the whole reasoning block.
    if (!resetAssistantState && state.messageId !== null) {
      const renderedThinking = buildThinkingMessage(state.service.thinkingText, []);
      if (renderedThinking) {
        state.service.thinkingCommittedLength = renderedThinking.length;
      }
    }

    state.messageId = null;
    state.lastSentText = "";
    state.entries = [];

    if (resetAssistantState) {
      state.service = { thinkingText: null, thinkingCommittedLength: 0, updates: [] };
      state.assistant = {
        messageId: null,
        fullText: "",
        committedLength: 0,
        replaySuppressionPrefix: null,
        archivedMessageIds: [],
      };
      return;
    }

    // Keep the thinking cursor across a message boundary. The same reasoning
    // stream continues in the next message, so only the not-yet-shown tail may
    // be rendered there — resetting it would re-send the whole accumulated
    // reasoning as a duplicate block.
    state.service = {
      thinkingText: state.service.thinkingText,
      thinkingCommittedLength: state.service.thinkingCommittedLength,
      updates: [],
    };

    if (state.assistant.messageId) {
      state.assistant.committedLength = state.assistant.fullText.length;
    }

    state.assistant.replaySuppressionPrefix =
      suppressAssistantReplay && visibleAssistantText ? visibleAssistantText : null;
  }

  async breakServiceBoundary(sessionId: string): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state) {
      return;
    }

    const hasAssistantEntry = state.entries.some((entry) => entry.kind === "assistant");
    const hasNonThinkingServiceEntry = state.entries.some(
      (entry) => entry.kind === "service" && entry.replaceKey !== THINKING_PREFIX,
    );
    const hasOnlyThinking =
      !hasNonThinkingServiceEntry &&
      state.entries.some((entry) => entry.kind === "service" && entry.replaceKey === THINKING_PREFIX);

    if (!hasAssistantEntry && !hasOnlyThinking) {
      return;
    }

    await this.sealCurrentMessage(sessionId, false, true);
  }

  async breakAssistantBoundary(sessionId: string, assistantMessageId: string): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state) {
      return;
    }

    // Break when there are tool/service updates OR a thinking block — the
    // assistant's final text must always start a fresh message, never be
    // appended onto an oversized thinking/rolled message (which would get
    // archived and deleted during final cleanup).
    const hasServiceEntry =
      state.service.updates.length > 0 ||
      state.entries.some(
        (entry) => entry.kind === "service" && entry.replaceKey === THINKING_PREFIX,
      );
    const hasAssistantEntry = state.entries.some((entry) => entry.kind === "assistant");
    if (!hasServiceEntry || hasAssistantEntry) {
      return;
    }

    if (state.assistant.messageId === assistantMessageId) {
      return;
    }

    await this.sealCurrentMessage(sessionId, false, false);
  }

  async flushSession(sessionId: string): Promise<void> {
    if (!this.states.has(sessionId)) {
      return;
    }

    this.clearTimer(sessionId);
    await this.enqueueTask(sessionId, async () => {
      await this.flushSessionState(sessionId);
    });
  }

  async finalizeCurrentMessage(
    sessionId: string,
    options: {
      includeKeyboard: boolean;
      renderedPart?: TelegramRenderedPart;
    },
  ): Promise<boolean> {
    const state = this.states.get(sessionId);
    if (!state || state.messageId === null) {
      return false;
    }

    this.clearTimer(sessionId);
    return await this.enqueueTask(sessionId, async () => {
      await this.flushSessionState(sessionId);

      const latestState = this.states.get(sessionId);
      if (!latestState || latestState.messageId === null) {
        return false;
      }

      const text = renderAndConvertEntries(latestState.entries);
      if (!text) {
        return false;
      }

      if (
        !this.canUseAssistantFormat(latestState) ||
        latestState.assistant.archivedMessageIds.length > 0
      ) {
        return false;
      }

      if (options.renderedPart && this.editRenderedPart) {
        await this.editRenderedPart(
          sessionId,
          latestState.messageId,
          options.renderedPart,
          options.includeKeyboard,
        );
      } else {
        await this.editText(
          sessionId,
          latestState.messageId,
          text,
          "html",
          options.includeKeyboard,
        );
      }
      latestState.lastSentText = text;
      latestState.messageId = null;
      latestState.lastSentText = "";
      latestState.entries = [];
      latestState.service = { thinkingText: null, thinkingCommittedLength: 0, updates: [] };
      latestState.assistant = {
        messageId: null,
        fullText: "",
        committedLength: 0,
        replaySuppressionPrefix: null,
        archivedMessageIds: [],
      };
      return true;
    });
  }

  /**
   * Deletes a transient stream message, tolerating failures. Cleanup runs after
   * the answer is already delivered, so a delete error must never abort the
   * cleanup or leave archived ids behind for the next turn to retry forever.
   */
  private async deleteTransientMessage(sessionId: string, messageId: number): Promise<void> {
    if (!this.deleteText) {
      return;
    }

    try {
      await this.deleteText(sessionId, messageId);
    } catch (error) {
      logger.warn("[LiveStream] Failed to delete transient message; continuing", {
        sessionId,
        messageId,
        error,
      });
    }
  }

  async cleanupAfterFinalDelivery(sessionId: string): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state) {
      return;
    }

    this.clearTimer(sessionId);
    await this.enqueueTask(sessionId, async () => {
      // The final answer is already delivered: from here on only in-place edits
      // of an existing stream message are allowed. Anything that would create a
      // new message lands below the answer, i.e. out of order.
      await this.flushSessionState(sessionId, false);

      // A flush can leave a retry timer behind (rate limit / failed send); that
      // timer would otherwise fire after the answer and emit the leftover.
      this.clearTimer(sessionId);

      const latestState = this.states.get(sessionId);
      if (!latestState) {
        return;
      }

      if (latestState.messageId === null) {
        for (const archivedMessageId of latestState.assistant.archivedMessageIds) {
          await this.deleteTransientMessage(sessionId, archivedMessageId);
        }
        this.resetTurnState(latestState, latestState.assistant.replaySuppressionPrefix);
        return;
      }

      for (const archivedMessageId of latestState.assistant.archivedMessageIds) {
        await this.deleteTransientMessage(sessionId, archivedMessageId);
      }
      latestState.assistant.archivedMessageIds = [];

      const hasAssistantEntry = latestState.entries.some((entry) => entry.kind === "assistant");
      if (!hasAssistantEntry) {
        return;
      }

      const remainingEntries = latestState.entries.filter((entry) => entry.kind !== "assistant");
      // This is the last render of the message: collapse the reasoning branch.
      const remainingText = renderAndConvertEntries(remainingEntries, true);

      if (!remainingText) {
        await this.deleteTransientMessage(sessionId, latestState.messageId);
        this.resetTurnState(latestState, latestState.assistant.replaySuppressionPrefix);
        return;
      }

      if (latestState.lastSentText !== remainingText) {
        await this.editText(sessionId, latestState.messageId, remainingText, "html", false);
        latestState.lastSentText = remainingText;
      }

      latestState.entries = remainingEntries;
      latestState.assistant = {
        messageId: null,
        fullText: "",
        committedLength: 0,
        replaySuppressionPrefix: latestState.assistant.replaySuppressionPrefix,
        archivedMessageIds: [],
      };
    });
  }

  /**
   * Drops everything that belongs to the turn that just finished. Combined with
   * cancelling the flush timer this is what guarantees that no leftover
   * thinking/tool entry can be sent *after* the final answer.
   */
  private resetTurnState(
    state: SessionState,
    replaySuppressionPrefix: string | null = null,
  ): void {
    state.messageId = null;
    state.lastSentText = "";
    state.entries = [];
    state.service = { thinkingText: null, thinkingCommittedLength: 0, updates: [] };
    state.assistant = {
      messageId: null,
      fullText: "",
      committedLength: 0,
      replaySuppressionPrefix,
      archivedMessageIds: [],
    };
  }

  async clearSession(sessionId: string, reason: string): Promise<void> {
    if (!this.states.has(sessionId)) {
      return;
    }

    logger.debug(`[LiveStream] Clearing session state: session=${sessionId}, reason=${reason}`);
    this.clearTimer(sessionId);
    await this.enqueueTask(sessionId, async () => undefined);
    this.states.delete(sessionId);
  }

  async clearAll(reason: string): Promise<void> {
    for (const sessionId of Array.from(this.states.keys())) {
      await this.clearSession(sessionId, reason);
    }
  }

  private getOrCreateState(sessionId: string): SessionState {
    const existing = this.states.get(sessionId);
    if (existing) {
      return existing;
    }

    const state: SessionState = {
      messageId: null,
      lastSentText: "",
      entries: [],
      assistant: {
        messageId: null,
        fullText: "",
        committedLength: 0,
        replaySuppressionPrefix: null,
        archivedMessageIds: [],
      },
      service: {
        thinkingText: null,
        thinkingCommittedLength: 0,
        updates: [],
      },
    };
    this.states.set(sessionId, state);
    return state;
  }

  private syncAssistantEntry(
    state: SessionState,
    assistantMessageId: string,
    fullText: string,
  ): void {
    if (state.assistant.messageId !== assistantMessageId) {
      state.assistant = {
        messageId: assistantMessageId,
        fullText,
        committedLength: 0,
        replaySuppressionPrefix: state.assistant.replaySuppressionPrefix,
        archivedMessageIds: state.assistant.archivedMessageIds,
      };
    } else {
      state.assistant.fullText = fullText;
    }

    if (state.assistant.committedLength > fullText.length) {
      state.assistant.committedLength = 0;
    }

    const rawSuffix = fullText.slice(state.assistant.committedLength);
    const visibleRange = getTrimmedRange(rawSuffix, state.assistant.committedLength);
    const existingIndex = state.entries.findIndex(
      (entry) => entry.kind === "assistant" && entry.messageId === assistantMessageId,
    );

    if (!visibleRange.text) {
      if (existingIndex >= 0) {
        state.entries.splice(existingIndex, 1);
      }
      return;
    }

    const nextEntry: AssistantEntry = {
      kind: "assistant",
      messageId: assistantMessageId,
      text: visibleRange.text,
      startOffset: visibleRange.start,
      endOffset: visibleRange.end,
    };

    const suppressionPrefix = state.assistant.replaySuppressionPrefix;
    if (suppressionPrefix && nextEntry.text.startsWith(suppressionPrefix)) {
      const trimmedText = nextEntry.text.slice(suppressionPrefix.length).trimStart();
      const consumedChars = nextEntry.text.length - trimmedText.length;
      state.assistant.replaySuppressionPrefix = null;

      if (!trimmedText) {
        if (existingIndex >= 0) {
          state.entries.splice(existingIndex, 1);
        }
        return;
      }

      nextEntry.text = trimmedText;
      nextEntry.startOffset += consumedChars;
    }

    if (existingIndex >= 0) {
      state.entries[existingIndex] = nextEntry;
      return;
    }

    state.entries.push(nextEntry);
  }

  private syncThinkingEntry(state: SessionState): void {
    const thinkingText = state.service.thinkingText?.trim() ?? "";
    // Raw reasoning text; the HTML renderer wraps it in an expandable blockquote
    // per message, so no per-line markers are needed any more.
    const fullRendered = buildThinkingMessage(thinkingText, []);
    const existingIndex = state.entries.findIndex(
      (entry) => entry.kind === "service" && entry.replaceKey === THINKING_PREFIX,
    );

    if (!fullRendered) {
      if (existingIndex >= 0) {
        state.entries.splice(existingIndex, 1);
      }
      return;
    }

    // Only render the uncommitted tail. Thinking is a growing message: the
    // committed prefix is archived in earlier rolled/sealed messages and must
    // not be re-sent on every update (which caused duplicated thinking blocks).
    const committed = Math.min(state.service.thinkingCommittedLength, fullRendered.length);
    const visible = fullRendered.slice(committed).trimStart();
    if (!visible) {
      return;
    }

    const nextEntry: ServiceEntry = {
      kind: "service",
      text: visible,
      replaceKey: THINKING_PREFIX,
    };

    if (existingIndex >= 0) {
      state.entries[existingIndex] = nextEntry;
      return;
    }

    state.entries.push(nextEntry);
  }

  private applyMutation(sessionId: string, mutate: (state: SessionState) => void): void {
    const state = this.getOrCreateState(sessionId);
    mutate(state);
    this.scheduleFlush(sessionId);
  }

  private clearTimer(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (!timer) {
      return;
    }

    clearTimeout(timer);
    this.timers.delete(sessionId);
  }

  private scheduleFlush(sessionId: string): void {
    if (this.timers.has(sessionId)) {
      return;
    }

    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.enqueueTask(sessionId, () => this.flushSessionState(sessionId));
    }, this.throttleMs);

    this.timers.set(sessionId, timer);
  }

  private scheduleRetryFlush(sessionId: string, retryAfterMs: number): void {
    this.clearTimer(sessionId);

    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.enqueueTask(sessionId, () => this.flushSessionState(sessionId));
    }, retryAfterMs);

    this.timers.set(sessionId, timer);
  }

  private enqueueTask<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previousTask = this.sessionTasks.get(sessionId) ?? Promise.resolve();
    const nextTask = previousTask
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        if (this.sessionTasks.get(sessionId) === nextTask) {
          this.sessionTasks.delete(sessionId);
        }
      });

    // The tracked promise must never reject: task failures are surfaced via the
    // returned `nextTask` (which callers await), while this stored variant only
    // exists for serialization. `nextTask.then(...)` on a rejected task would
    // otherwise create an unawaited rejected promise -> unhandled rejection.
    this.sessionTasks.set(
      sessionId,
      nextTask.then(
        () => undefined,
        () => undefined,
      ),
    );
    return nextTask;
  }

  private commitAssistantProgress(state: SessionState, sentEntries: StreamEntry[]): void {
    for (const entry of sentEntries) {
      if (entry.kind !== "assistant") {
        continue;
      }

      if (state.assistant.messageId !== entry.messageId) {
        continue;
      }

      state.assistant.committedLength = Math.min(state.assistant.fullText.length, entry.endOffset);
    }
  }

  private commitThinkingProgress(state: SessionState, sentEntries: StreamEntry[]): void {
    for (const entry of sentEntries) {
      if (entry.kind !== "service" || entry.replaceKey !== THINKING_PREFIX) {
        continue;
      }

      state.service.thinkingCommittedLength += entry.text.length;
    }
  }

  /**
   * Seals the reasoning in `messageId` into its collapsed, `expandable` form.
   *
   * Telegram stores the collapsed/expanded state only in the client's local
   * rendering of a message version — every edit collapses the quote again, and
   * that height collapse is also what scrolls the chat up by several screens.
   * The stream therefore shows reasoning as a plain quote while it grows (so it
   * stays readable live) and collapses exactly once, here, as the final edit of
   * a message that is never modified again afterwards.
   */
  private async collapseThinkingInMessage(
    sessionId: string,
    messageId: number,
    entries: StreamEntry[],
  ): Promise<void> {
    const hasThinking = entries.some(
      (entry) => entry.kind === "service" && entry.replaceKey === THINKING_PREFIX,
    );
    if (!hasThinking) {
      return;
    }

    const finalText = renderAndConvertEntries(entries, true);
    if (!finalText || finalText.length > TELEGRAM_MESSAGE_LIMIT) {
      return;
    }

    try {
      await this.editText(sessionId, messageId, finalText, "html", false);
    } catch (error) {
      const retryAfterMs = getTelegramRetryAfterMs(error);
      if (!retryAfterMs) {
        logger.warn("[LiveStream] Failed to collapse sealed thinking block", {
          sessionId,
          messageId,
          error,
        });
        return;
      }

      logger.info(
        `[LiveStream] Telegram rate limit; collapsing sealed thinking block deferred ${retryAfterMs}ms`,
        { sessionId },
      );
      this.scheduleRetryFlush(sessionId, retryAfterMs + 100);
    }
  }

  private canUseAssistantFormat(state: SessionState): boolean {
    return (
      state.entries.length === 1 &&
      state.entries[0]?.kind === "assistant" &&
      state.entries[0].messageId === state.assistant.messageId
    );
  }

  private async flushSessionState(sessionId: string, allowNewMessage = true): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state) {
      return;
    }

    while (true) {
      const text = renderAndConvertEntries(state.entries);
      if (!text) {
        logger.debug("[LiveStream] No text to flush", { sessionId, entryCount: state.entries.length });
        return;
      }

      if (text.length <= TELEGRAM_MESSAGE_LIMIT) {
        if (state.messageId === null) {
          if (!allowNewMessage) {
            // Final delivery already happened — creating a message now would
            // place old thinking/tool content below the answer.
            return;
          }

          try {
            logger.debug("[LiveStream] Sending new stream message", {
              sessionId,
              textLen: text.length,
            });
            const messageId = await this.sendText(sessionId, text, "html", false);
            if (messageId === null) {
              logger.debug("[LiveStream] sendText returned null (routing?)", { sessionId });
              return;
            }

            state.messageId = messageId;
            state.lastSentText = text;
            return;
          } catch (error) {
            const retryAfterMs = getTelegramRetryAfterMs(error);
            if (retryAfterMs) {
              logger.info(
                `[LiveStream] Telegram rate limit; retrying stream send in ${retryAfterMs}ms`,
                {
                  sessionId,
                },
              );
              this.scheduleRetryFlush(sessionId, retryAfterMs + 100);
              return;
            }

            logger.warn("[LiveStream] Failed to send stream message", { sessionId, error });
            return;
          }
        }

        if (state.lastSentText === text) {
          return;
        }

        try {
          logger.debug("[LiveStream] Editing stream message", {
            sessionId,
            messageId: state.messageId,
            textLen: text.length,
          });
          await this.editText(sessionId, state.messageId, text, "html", false);
          state.lastSentText = text;
        } catch (error) {
          const retryAfterMs = getTelegramRetryAfterMs(error);
          if (retryAfterMs) {
            logger.info(
              `[LiveStream] Telegram rate limit; retrying stream edit in ${retryAfterMs}ms`,
              {
                sessionId,
              },
            );
            this.scheduleRetryFlush(sessionId, retryAfterMs + 100);
            return;
          }

          logger.warn("[LiveStream] Failed to edit stream message", { sessionId, error });
        }
        return;
      }

      const { sentEntries, remainingEntries } = splitEntriesForLimit(state.entries);
      // This message is sealed right below (the pointer is dropped), so it gets
      // its final, collapsed thinking rendering here — the last time it is
      // rendered. Anything still arriving below continues in the next message.
      const prefixText = renderAndConvertEntries(sentEntries, true);
      if (!prefixText) {
        return;
      }

      if (state.messageId === null && !allowNewMessage) {
        return;
      }

      try {
        if (state.messageId === null) {
          const messageId = await this.sendText(sessionId, prefixText, "html", false);
          if (messageId === null) {
            return;
          }

          state.messageId = messageId;
        } else if (state.lastSentText !== prefixText) {
          await this.editText(sessionId, state.messageId, prefixText, "html", false);
        }
      } catch (error) {
        const retryAfterMs = getTelegramRetryAfterMs(error);
        if (retryAfterMs) {
          logger.info(
            `[LiveStream] Telegram rate limit; retrying rolled stream sync in ${retryAfterMs}ms`,
            {
              sessionId,
            },
          );
          this.scheduleRetryFlush(sessionId, retryAfterMs + 100);
          return;
        }

        logger.warn("[LiveStream] Failed to sync rolled stream message", { sessionId, error });
        return;
      }

      state.lastSentText = prefixText;
      this.commitAssistantProgress(state, sentEntries);
      this.commitThinkingProgress(state, sentEntries);
      if (
        state.messageId !== null &&
        sentEntries.some((entry) => entry.kind === "assistant") &&
        !state.assistant.archivedMessageIds.includes(state.messageId)
      ) {
        state.assistant.archivedMessageIds.push(state.messageId);
      }
      state.messageId = null;
      state.lastSentText = "";
      state.entries = remainingEntries;
    }
  }
}
