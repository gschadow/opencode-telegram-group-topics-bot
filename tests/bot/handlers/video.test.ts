import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import {
  handleVideoMessage,
  type VideoHandlerDeps,
} from "../../../src/bot/handlers/video.js";
import { t } from "../../../src/i18n/index.js";

function createVideoContext(overrides: Record<string, unknown> = {}): {
  ctx: Context;
  replyMock: ReturnType<typeof vi.fn>;
} {
  const replyMock = vi.fn().mockResolvedValue({ message_id: 101 });
  const ctx = {
    chat: { id: 777 },
    message: {
      video: {
        file_id: "video-file-id",
        file_unique_id: "video-unique-id",
        file_name: "exemplo.mp4",
        mime_type: "video/mp4",
        file_size: 4_000_000,
        duration: 42,
      },
      caption: "",
      ...overrides,
    },
    reply: replyMock,
    api: { getFile: vi.fn() },
  } as unknown as Context;
  return { ctx, replyMock };
}

function createVideoDeps(overrides: Partial<VideoHandlerDeps> = {}): {
  deps: VideoHandlerDeps;
  processPromptMock: ReturnType<typeof vi.fn>;
  downloadMock: ReturnType<typeof vi.fn>;
  persistMock: ReturnType<typeof vi.fn>;
} {
  const processPromptMock = vi.fn().mockResolvedValue(true);
  const downloadMock = vi.fn().mockImplementation(async () => {
    const localPath = path.join(
      os.tmpdir(),
      `video-test-${Date.now()}-${Math.random().toString(36).slice(2)}.mp4`,
    );
    await fs.writeFile(localPath, "fake video bytes");
    return {
      localPath,
      fileName: "exemplo.mp4",
      fileSize: Buffer.byteLength("fake video bytes"),
    };
  });
  const persistMock = vi.fn(async () => "/persisted/exemplo.mp4");
  const deps: VideoHandlerDeps = {
    bot: {} as VideoHandlerDeps["bot"],
    ensureEventSubscription: vi.fn().mockResolvedValue(undefined),
    downloadFile: downloadMock,
    persistFile: persistMock,
    processPrompt: processPromptMock,
    ...overrides,
  };
  return { deps, processPromptMock, downloadMock, persistMock };
}

describe("bot/handlers/video", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("persists the video and hands the path and caption to the agent", async () => {
    const { ctx, replyMock } = createVideoContext({ caption: "faz um vídeo assim" });
    const { deps, processPromptMock, downloadMock, persistMock } = createVideoDeps();

    await handleVideoMessage(ctx, deps);

    expect(replyMock).toHaveBeenCalledWith(t("bot.file_downloading"));
    expect(downloadMock).toHaveBeenCalledWith(ctx.api, "video-file-id");
    expect(persistMock).toHaveBeenCalledWith(
      expect.objectContaining({ fileName: "exemplo.mp4" }),
      "exemplo.mp4",
    );
    expect(processPromptMock).toHaveBeenCalledWith(
      ctx,
      expect.stringContaining("/persisted/exemplo.mp4"),
      deps,
    );
    expect(processPromptMock).toHaveBeenCalledWith(
      ctx,
      expect.stringContaining("faz um vídeo assim"),
      deps,
    );
  });

  it("handles animation messages", async () => {
    const { ctx } = createVideoContext({
      video: undefined,
      animation: {
        file_id: "anim-id",
        file_unique_id: "anim-unique",
        mime_type: "video/mp4",
        file_size: 1000,
      },
    });
    const { deps, processPromptMock } = createVideoDeps();

    await handleVideoMessage(ctx, deps);

    expect(processPromptMock).toHaveBeenCalledWith(
      ctx,
      expect.stringContaining("animation.mp4"),
      deps,
    );
  });

  it("reports a download error", async () => {
    const { ctx, replyMock } = createVideoContext();
    const { deps } = createVideoDeps({
      downloadFile: vi.fn().mockRejectedValue(new Error("file is too big")),
    });

    await handleVideoMessage(ctx, deps);

    expect(replyMock).toHaveBeenCalledWith(t("bot.file_download_error"));
  });

  it("cleans up the temp file even if persisting fails", async () => {
    const { ctx, replyMock } = createVideoContext();
    let tempPath = "";
    const downloadMock = vi.fn(async () => {
      tempPath = path.join(os.tmpdir(), `video-fail-${Date.now()}.mp4`);
      await fs.writeFile(tempPath, "x");
      return { localPath: tempPath, fileName: "v.mp4", fileSize: 1 };
    });
    const { deps } = createVideoDeps({
      downloadFile: downloadMock,
      persistFile: vi.fn().mockRejectedValue(new Error("disk full")),
    });

    await handleVideoMessage(ctx, deps);

    expect(replyMock).toHaveBeenLastCalledWith(t("bot.file_download_error"));
    await expect(fs.access(tempPath)).rejects.toThrow();
  });
});
