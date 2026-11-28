import fs from "node:fs/promises";
import type { Context } from "grammy";
import { config } from "../../config.js";
import { isSttConfigured, transcribeAudio, type SttResult } from "../../stt/client.js";
import { ensureSupportedAudioFilename } from "../../stt/audio-format.js";
import { processUserPrompt, type ProcessPromptDeps } from "./prompt.js";
import {
  downloadTelegramFile,
  removeDownloadedFile,
  toDataUri,
  type DownloadedFile,
} from "../utils/file-download.js";
import type { FilePartInput } from "../../opencode/v1-types.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";
import { createPlainRenderedParts } from "../utils/assistant-rendering.js";
import { getScopeFromContext, getThreadSendOptions } from "../scope.js";
import { retryOnTelegramRateLimit } from "../utils/send-with-markdown-fallback.js";

const TELEGRAM_MESSAGE_LIMIT = 4096;

/**
 * Splits a transcription into Telegram-sized chunks. The first chunk carries
 * the "recognized" prefix; the remaining chunks are sent as follow-up messages.
 */
function splitRecognizedText(recognizedText: string, prefixLength: number): string[] {
  const maxLength = Math.max(1, TELEGRAM_MESSAGE_LIMIT - prefixLength);
  return createPlainRenderedParts(recognizedText, maxLength).map((part) => part.text);
}

/**
 * Returns the transcription split into Telegram-sized chunks, the first one
 * carrying the "recognized" prefix.
 */
function recognizedChunks(recognizedText: string): string[] {
  return splitRecognizedText(recognizedText, t("stt.recognized", { text: "" }).length);
}

/**
 * Shows the full recognized text in the chat.
 *
 * Short transcriptions replace the status message as before. Long ones (e.g. a
 * one-hour voice message) exceed Telegram's 4096-character message limit, which
 * used to make the edit fail silently and hide the transcription entirely; they
 * are split across consecutive messages in the same topic instead.
 */
async function showRecognizedText(
  ctx: Context,
  statusMessageId: number,
  recognizedText: string,
): Promise<void> {
  const prefix = t("stt.recognized", { text: "" });
  const [firstChunk, ...remainingChunks] = recognizedChunks(recognizedText);

  await retryOnTelegramRateLimit(
    () => ctx.api.editMessageText(ctx.chat!.id, statusMessageId, `${prefix}${firstChunk}`),
    (retryAfterMs, attempt) => {
      logger.info(
        `[Voice] Telegram rate limit; retrying transcription display in ${retryAfterMs}ms`,
        { attempt },
      );
    },
  );

  if (remainingChunks.length === 0) {
    return;
  }

  logger.info("[Voice] Long transcription split into multiple messages", {
    chunks: remainingChunks.length + 1,
    characters: recognizedText.length,
  });

  const sendOptions = getThreadSendOptions(getScopeFromContext(ctx)?.threadId ?? null);
  for (const chunk of remainingChunks) {
    await ctx.api.sendMessage(ctx.chat!.id, chunk, sendOptions);
  }
}

/** Sends the transcription as new messages, used when the status message cannot be edited. */
async function sendRecognizedText(ctx: Context, recognizedText: string): Promise<void> {
  const prefix = t("stt.recognized", { text: "" });
  const [firstChunk, ...remainingChunks] = recognizedChunks(recognizedText);
  const sendOptions = getThreadSendOptions(getScopeFromContext(ctx)?.threadId ?? null);

  await ctx.api.sendMessage(ctx.chat!.id, `${prefix}${firstChunk}`, sendOptions);
  for (const chunk of remainingChunks) {
    await ctx.api.sendMessage(ctx.chat!.id, chunk, sendOptions);
  }
}

const AUDIO_MIME_BY_EXTENSION: Record<string, string> = {
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  flac: "audio/flac",
};

/** OpenCode rejects attachments larger than this (see SessionPrompt.MATERIALIZE). */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/**
 * Keeps the original recording with the session as a file attachment.
 *
 * Transcription alone used to leave the audio nowhere: the agent saw the text,
 * the temp download was deleted, and the recording could never be listened to,
 * re-transcribed or embedded in an answer. Attaching the bytes stores them in
 * the session payload (the model is not sent audio, it just becomes part of the
 * session record) where `telegram_session_media` can list and extract it later.
 *
 * @returns File part for the prompt, or null when the file cannot be attached
 */
function buildAudioFilePart(
  buffer: Buffer,
  filename: string,
  declaredMime: string | undefined,
): FilePartInput | null {
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_ATTACHMENT_BYTES) {
    return null;
  }

  const extension = filename.split(".").pop()?.toLowerCase() ?? "";
  const mime = declaredMime || AUDIO_MIME_BY_EXTENSION[extension] || "audio/ogg";

  return { type: "file", mime, filename, url: toDataUri(buffer, mime) };
}

export interface VoiceMessageDeps extends ProcessPromptDeps {
  isSttConfigured?: () => boolean;
  downloadTelegramFile?: (
    ctx: Context,
    fileId: string,
  ) => Promise<DownloadedFile | null>;
  transcribeAudio?: (audioBuffer: Buffer, filename: string) => Promise<SttResult>;
  processPrompt?: (
    ctx: Context,
    text: string,
    deps: ProcessPromptDeps,
    fileParts?: FilePartInput[],
    options?: { responseMode?: "text_only" | "text_and_tts" },
  ) => Promise<boolean>;
}

/**
 * Downloads the audio file from Telegram servers to a local temp file.
 *
 * @returns Temp file info, or null on failure
 */
async function downloadVoiceFile(
  ctx: Context,
  fileId: string,
): Promise<DownloadedFile | null> {
  try {
    const downloaded = await downloadTelegramFile(ctx.api, fileId);

    logger.debug(`[Voice] Downloaded file: ${downloaded.fileName} (${downloaded.fileSize} bytes)`);
    return downloaded;
  } catch (err) {
    logger.error("[Voice] Error downloading file from Telegram:", err);
    return null;
  }
}

/**
 * Creates the voice message handler function.
 *
 * The factory pattern is used so that `bot` and `ensureEventSubscription` dependencies
 * can be injected from createBot() without circular imports.
 */
export function createVoiceHandler(deps: VoiceMessageDeps) {
  return async (ctx: Context): Promise<void> => {
    await handleVoiceMessage(ctx, deps);
  };
}

/**
 * Handles incoming voice and audio messages:
 * 1. Checks if STT is configured
 * 2. Downloads the audio file from Telegram
 * 3. Sends "recognizing..." status message
 * 4. Calls STT API
 * 5. Shows recognized text
 * 6. Passes text to processUserPrompt
 */
export async function handleVoiceMessage(ctx: Context, deps: VoiceMessageDeps): Promise<void> {
  const sttConfigured = deps.isSttConfigured ?? isSttConfigured;
  const downloadFile = deps.downloadTelegramFile ?? downloadVoiceFile;
  const transcribe = deps.transcribeAudio ?? transcribeAudio;
  const processPrompt = deps.processPrompt ?? processUserPrompt;

  // Determine file_id from voice or audio message
  const voice = ctx.message?.voice;
  const audio = ctx.message?.audio;
  const fileId = voice?.file_id ?? audio?.file_id;

  if (!fileId) {
    logger.warn("[Voice] Received voice/audio message with no file_id");
    return;
  }

  // Check if STT is configured
  if (!sttConfigured()) {
    await ctx.reply(t("stt.not_configured"));
    return;
  }

  // Send "recognizing..." status message (will be edited later). A failed
  // courtesy message — flood control is the common case — must never cost the
  // transcription itself: the status line is optional, the prompt is not.
  const statusMessage = await ctx.reply(t("stt.recognizing")).catch((error) => {
    logger.warn("[Voice] Could not send the recognizing status message; continuing", error);
    return null;
  });
  const statusMessageId = statusMessage?.message_id;

  try {
    // Download the audio file from Telegram
    const fileData = await downloadFile(ctx, fileId);
    if (!fileData) {
      if (statusMessageId !== undefined) {
        await ctx.api
          .editMessageText(
            ctx.chat!.id,
            statusMessageId,
            t("stt.error", { error: "download failed" }),
          )
          .catch(() => {});
      }
      return;
    }

    try {
      const audioBuffer = await fs.readFile(fileData.localPath);

      // Whisper-compatible APIs validate the *extension* of the uploaded
      // filename. Telegram reports `.oga` (not accepted) and sometimes no
      // extension at all, so derive one from the audio bytes before sending.
      const filename = ensureSupportedAudioFilename(fileData.fileName, audioBuffer);
      if (filename !== fileData.fileName) {
        logger.debug(`[Voice] Renamed audio for STT: ${fileData.fileName} -> ${filename}`);
      }

      // Transcribe the audio
      const result = await transcribe(audioBuffer, filename);

      const recognizedText = result.text.trim();
      if (!recognizedText) {
        if (statusMessageId !== undefined) {
          await ctx.api
            .editMessageText(ctx.chat!.id, statusMessageId, t("stt.empty_result"))
            .catch(() => {});
        }
        return;
      }

      // Show the full recognized text. Telegram rejects single messages over
      // 4096 characters, which used to drop long transcriptions silently, so
      // long text is split across multiple messages. When the status message
      // cannot be edited (flood control, deleted message), the transcript is
      // sent as a fresh message instead of being lost while the answer streams.
      try {
        if (statusMessageId === undefined) {
          await sendRecognizedText(ctx, recognizedText);
        } else {
          await showRecognizedText(ctx, statusMessageId, recognizedText);
        }
      } catch (editError) {
        logger.warn("[Voice] Could not edit status message with transcription; sending it as a new message", editError);
        await sendRecognizedText(ctx, recognizedText).catch((sendError) => {
          logger.error("[Voice] Failed to show recognized text at all", sendError);
        });
      }

      logger.info(`[Voice] Transcribed audio: ${recognizedText.length} chars`);

      const rawNotePrompt = config.stt.notePrompt.trim();
      const notePrompt = ["", "false", "0"].includes(rawNotePrompt.toLowerCase())
        ? ""
        : rawNotePrompt;
      const promptText = notePrompt ? `[Note: ${notePrompt}]\n${recognizedText}` : recognizedText;

      if (notePrompt) {
        logger.debug(`[Voice] Added STT note to LLM prompt: [Note: ${notePrompt}]`);
      }

      // Process the recognized text as a prompt
      const audioFilePart = buildAudioFilePart(
        audioBuffer,
        filename,
        voice?.mime_type ?? audio?.mime_type,
      );
      if (!audioFilePart) {
        logger.warn(
          `[Voice] Recording not attached to the session (${audioBuffer.byteLength} bytes): ` +
            "empty or above the attachment size limit",
        );
      }

      await processPrompt(ctx, promptText, deps, audioFilePart ? [audioFilePart] : []);
    } finally {
      await removeDownloadedFile(fileData.localPath);
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "unknown error";
    logger.error("[Voice] Error processing voice message:", err);

    try {
      if (statusMessageId === undefined) {
        throw new Error("no status message");
      }
      await ctx.api.editMessageText(
        ctx.chat!.id,
        statusMessageId,
        t("stt.error", { error: errorMessage }),
      );
    } catch {
      // If we can't edit the status message, try sending a new one
      await ctx.reply(t("stt.error", { error: errorMessage })).catch(() => {});
    }
  }
}
