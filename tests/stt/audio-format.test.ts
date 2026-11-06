import { describe, expect, it } from "vitest";
import {
  detectAudioExtension,
  ensureSupportedAudioFilename,
  hasSupportedAudioExtension,
} from "../../src/stt/audio-format.js";

function oggBuffer(): Buffer {
  return Buffer.concat([Buffer.from("OggS", "ascii"), Buffer.alloc(12)]);
}

function mp3Buffer(): Buffer {
  return Buffer.concat([Buffer.from("ID3", "ascii"), Buffer.alloc(12)]);
}

describe("stt/audio-format", () => {
  it.each(["file_1.ogg", "file_2.mp3", "file_3.m4a", "file_4.wav", "file_5.webm", "clip.MP4"])(
    "accepts %s as a supported STT filename",
    (fileName) => {
      expect(hasSupportedAudioExtension(fileName)).toBe(true);
    },
  );

  it.each(["file_1.oga", "file_2", "file_3.amr", "file_4.bin"])(
    "rejects %s as an unsupported STT filename",
    (fileName) => {
      expect(hasSupportedAudioExtension(fileName)).toBe(false);
    },
  );

  it("detects Ogg from magic bytes", () => {
    expect(detectAudioExtension(oggBuffer())).toBe(".ogg");
  });

  it("detects MP3 from an ID3 tag", () => {
    expect(detectAudioExtension(mp3Buffer())).toBe(".mp3");
  });

  it("detects WAV, FLAC, M4A and WebM containers", () => {
    expect(
      detectAudioExtension(
        Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.alloc(4), Buffer.from("WAVE", "ascii")]),
      ),
    ).toBe(".wav");
    expect(detectAudioExtension(Buffer.concat([Buffer.from("fLaC", "ascii"), Buffer.alloc(4)]))).toBe(
      ".flac",
    );
    expect(
      detectAudioExtension(
        Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.from("ftypM4A ", "ascii")]),
      ),
    ).toBe(".m4a");
    expect(
      detectAudioExtension(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00])),
    ).toBe(".webm");
  });

  it("returns null for content it cannot recognize", () => {
    expect(detectAudioExtension(Buffer.from("not audio"))).toBeNull();
    expect(detectAudioExtension(Buffer.alloc(0))).toBeNull();
  });

  it("keeps an already supported filename untouched", () => {
    expect(ensureSupportedAudioFilename("file_1.mp3", oggBuffer())).toBe("file_1.mp3");
  });

  it("renames Telegram .oga voice files to the detected extension", () => {
    expect(ensureSupportedAudioFilename("file_12.oga", oggBuffer())).toBe("file_12.ogg");
  });

  it("derives an extension for extension-less Telegram voice files", () => {
    expect(ensureSupportedAudioFilename("file_457", oggBuffer())).toBe("file_457.ogg");
    expect(ensureSupportedAudioFilename("file_458", mp3Buffer())).toBe("file_458.mp3");
  });

  it("keeps the original name when the format cannot be detected", () => {
    expect(ensureSupportedAudioFilename("file_459", Buffer.from("garbage"))).toBe("file_459");
  });
});
