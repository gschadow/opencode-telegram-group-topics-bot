import fs from "node:fs/promises";
import type { Context } from "grammy";
import { config } from "../../config.js";
import { processUserPrompt, type ProcessPromptDeps } from "./prompt.js";
import {
  downloadTelegramFile,
  removeDownloadedFile,
  persistDownloadedFile,
  toDataUri,
  isTextMimeType,
  isFileSizeAllowed,
  formatFileSize,
  type DownloadedFile,
} from "../utils/file-download.js";
import { getModelCapabilities, supportsInput } from "../../model/capabilities.js";
import { readScopeSessionModel } from "../../model/session-state.js";
import { getScopeKeyFromContext } from "../scope.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";
import type { FilePartInput, Model } from "../../opencode/v1-types.js";

export interface DocumentHandlerDeps extends ProcessPromptDeps {
  downloadFile?: (
    api: Context["api"],
    fileId: string,
  ) => Promise<DownloadedFile>;
  getModelCapabilities?: (
    providerId: string,
    modelId: string,
  ) => Promise<Model["capabilities"] | null>;
  getStoredModel?: () => { providerID: string; modelID: string } | Promise<{ providerID: string; modelID: string } | null>;
  persistFile?: (file: DownloadedFile, preferredName?: string) => Promise<string>;
  processPrompt?: (
    ctx: Context,
    text: string,
    deps: ProcessPromptDeps,
    fileParts?: FilePartInput[],
  ) => Promise<boolean>;
}

export async function handleDocumentMessage(
  ctx: Context,
  deps: DocumentHandlerDeps,
): Promise<void> {
  const downloadFile = deps.downloadFile ?? downloadTelegramFile;
  const getCapabilities = deps.getModelCapabilities ?? getModelCapabilities;
  const getStored = deps.getStoredModel ?? (() => readScopeSessionModel(getScopeKeyFromContext(ctx)));
  const processPrompt = deps.processPrompt ?? processUserPrompt;
  const persistFile = deps.persistFile ?? persistDownloadedFile;

  const doc = ctx.message?.document;
  if (!doc) {
    return;
  }

  const caption = ctx.message.caption || "";
  const mimeType = doc.mime_type || "";
  const filename = doc.file_name || "document";

  try {
    if (isTextMimeType(mimeType)) {
      if (!isFileSizeAllowed(doc.file_size, config.files.maxFileSizeKb)) {
        logger.warn(
          `[Document] Text file too large: ${filename} (${doc.file_size} bytes > ${config.files.maxFileSizeKb}KB)`,
        );
        await ctx.reply(
          t("bot.text_file_too_large", { maxSizeKb: String(config.files.maxFileSizeKb) }),
        );
        return;
      }

      await ctx.reply(t("bot.file_downloading"));
      const downloadedFile = await downloadFile(ctx.api, doc.file_id);

      try {
        const textContent = await fs.readFile(downloadedFile.localPath, "utf-8");

        const promptWithFile = `--- Content of ${filename} ---\n${textContent}\n--- End of file ---\n\n${caption}`;

        logger.info(
          `[Document] Sending text file (${downloadedFile.fileSize} bytes, ${filename}) as prompt`,
        );

        await processPrompt(ctx, promptWithFile, deps);
      } finally {
        await removeDownloadedFile(downloadedFile.localPath);
      }
      return;
    }

    if (mimeType === "application/pdf") {
      // The model belongs to the session; when it has none yet the backend
      // decides, so do not block the upload on a guess.
      const sessionModel = await getStored();
      const capabilities = sessionModel?.providerID
        ? await getCapabilities(sessionModel.providerID, sessionModel.modelID)
        : null;

      if (capabilities && !supportsInput(capabilities, "pdf")) {
        logger.warn(
          `[Document] Model ${sessionModel?.providerID}/${sessionModel?.modelID} doesn't support PDF input`,
        );
        await ctx.reply(t("bot.model_no_pdf"));

        if (caption.trim().length > 0) {
          await processPrompt(ctx, caption, deps);
        }
        return;
      }

      await ctx.reply(t("bot.file_downloading"));
      const downloadedFile = await downloadFile(ctx.api, doc.file_id);

      try {
        const buffer = await fs.readFile(downloadedFile.localPath);
        const dataUri = toDataUri(buffer, mimeType);

        const filePart: FilePartInput = {
          type: "file",
          mime: mimeType,
          filename: filename,
          url: dataUri,
        };

        logger.info(
          `[Document] Sending PDF (${downloadedFile.fileSize} bytes, ${filename}) with prompt`,
        );

        await processPrompt(ctx, caption, deps, [filePart]);
      } finally {
        await removeDownloadedFile(downloadedFile.localPath);
      }
      return;
    }

    if (isEpubDocument(mimeType, filename)) {
      await ctx.reply(t("bot.file_downloading"));
      const downloadedFile = await downloadFile(ctx.api, doc.file_id);

      try {
        const persistedPath = await persistFile(downloadedFile, filename);
        const promptWithFile =
          `--- Attached EPUB saved to ${persistedPath} ` +
          `(${formatFileSize(downloadedFile.fileSize)}) ---\n` +
          `The file is on disk; read it from that path (do not re-download it).\n\n${caption}`;

        logger.info(
          `[Document] Persisted EPUB (${downloadedFile.fileSize} bytes, ${filename}) to ${persistedPath}`,
        );

        await processPrompt(ctx, promptWithFile, deps);
      } finally {
        await removeDownloadedFile(downloadedFile.localPath);
      }
      return;
    }

    logger.debug(`[Document] Unsupported document MIME type: ${mimeType}, ignoring`);
  } catch (err) {
    logger.error("[Document] Error handling document message:", err);
    await ctx.reply(t("bot.file_download_error"));
  }
}

const EPUB_MIME_TYPE = "application/epub+zip";

/**
 * An EPUB is a zip archive the model cannot read inline, and it is far too big
 * to send as a prompt. It is persisted to disk and the agent gets the path.
 * Some clients upload with a generic `application/octet-stream`, so the file
 * extension is the fallback signal.
 */
export function isEpubDocument(mimeType: string, fileName: string): boolean {
  return mimeType === EPUB_MIME_TYPE || fileName.toLowerCase().endsWith(".epub");
}
