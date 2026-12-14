import type { Context } from "grammy";
import { processUserPrompt, type ProcessPromptDeps } from "./prompt.js";
import {
  downloadTelegramFile,
  removeDownloadedFile,
  persistDownloadedFile,
  formatFileSize,
  type DownloadedFile,
} from "../utils/file-download.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";

export interface VideoHandlerDeps extends ProcessPromptDeps {
  downloadFile?: (api: Context["api"], fileId: string) => Promise<DownloadedFile>;
  persistFile?: (file: DownloadedFile, preferredName?: string) => Promise<string>;
  processPrompt?: (
    ctx: Context,
    text: string,
    deps: ProcessPromptDeps,
  ) => Promise<boolean>;
}

type TelegramVideoLike = {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  duration?: number;
};

/**
 * Videos are too large (and not text) to send inline as an attachment, so the
 * same route as EPUB: download, persist to the attachments directory, and hand
 * the absolute path to the agent (it can ffprobe / extract frames itself).
 */
export async function handleVideoMessage(
  ctx: Context,
  deps: VideoHandlerDeps,
): Promise<void> {
  const downloadFile = deps.downloadFile ?? downloadTelegramFile;
  const persistFile = deps.persistFile ?? persistDownloadedFile;
  const processPrompt = deps.processPrompt ?? processUserPrompt;

  const msg = ctx.message as unknown as {
    video?: TelegramVideoLike;
    animation?: TelegramVideoLike;
    video_note?: TelegramVideoLike;
    caption?: string;
  } | undefined;

  const video = msg?.video ?? msg?.animation ?? msg?.video_note;
  if (!video) {
    return;
  }

  const kind = msg?.video ? "video" : msg?.animation ? "animation" : "video_note";
  const caption = msg?.caption || "";
  const filename =
    video.file_name || (kind === "animation" ? "animation.mp4" : "video.mp4");

  try {
    await ctx.reply(t("bot.file_downloading"));
    const downloadedFile = await downloadFile(ctx.api, video.file_id);
    let persistedPath: string;

    try {
      persistedPath = await persistFile(downloadedFile, filename);
    } finally {
      await removeDownloadedFile(downloadedFile.localPath);
    }

    const promptWithFile =
      `--- Attached ${kind} ${filename} saved to ${persistedPath} ` +
      `(${formatFileSize(downloadedFile.fileSize)}) ---\n` +
      `The file is on disk; inspect it from that path (ffprobe, extract frames with ffmpeg). ` +
      `Do not re-download it.\n\n${caption}`;

    logger.info(
      `[Video] Persisted ${kind} (${downloadedFile.fileSize} bytes, ${filename}) to ${persistedPath}`,
    );

    await processPrompt(ctx, promptWithFile, deps);
  } catch (err) {
    logger.error("[Video] Error handling video message:", err);
    await ctx.reply(t("bot.file_download_error"));
  }
}
