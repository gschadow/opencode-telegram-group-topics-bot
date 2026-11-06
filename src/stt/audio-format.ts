/**
 * Audio filename normalization for Whisper-compatible STT APIs.
 *
 * These APIs decide whether an upload is acceptable from the *extension* of the
 * multipart filename, not from the bytes, and reject everything outside a fixed
 * allowlist (Groq: flac, mp3, mp4, mpeg, mpga, m4a, ogg, opus, wav, webm) with
 * HTTP 400 `unsupported_audio_format`.
 *
 * Telegram normally reports voice messages as `voice/file_12.oga` (Ogg/Opus,
 * which the API does not list) but sometimes as `voice/file_12` with no
 * extension at all. Uploading either name verbatim fails, so the container is
 * detected from the file's magic bytes and a supported extension is applied.
 */

/** Extensions accepted by Whisper-compatible STT APIs (Groq/OpenAI). */
export const SUPPORTED_AUDIO_EXTENSIONS = [
  ".flac",
  ".mp3",
  ".mp4",
  ".mpeg",
  ".mpga",
  ".m4a",
  ".ogg",
  ".opus",
  ".wav",
  ".webm",
] as const;

/**
 * Returns true when the filename already ends with an extension the STT API
 * accepts (case-insensitive).
 */
export function hasSupportedAudioExtension(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return SUPPORTED_AUDIO_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/**
 * Detects the audio container from magic bytes.
 *
 * @returns The matching supported extension, or null when the format cannot be
 *   recognized (or is not supported by the STT API).
 */
export function detectAudioExtension(buffer: Buffer): string | null {
  if (buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "OggS") {
    return ".ogg";
  }

  if (buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "fLaC") {
    return ".flac";
  }

  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE"
  ) {
    return ".wav";
  }

  // ISO base media (MP4/M4A): size + "ftyp" at offset 4.
  if (buffer.length >= 8 && buffer.toString("ascii", 4, 8) === "ftyp") {
    return ".m4a";
  }

  // Matroska/WebM EBML header.
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return ".webm";
  }

  // MP3: ID3v2 tag or an MPEG audio frame sync (0xFFE0 mask).
  if (buffer.length >= 3 && buffer.toString("ascii", 0, 3) === "ID3") {
    return ".mp3";
  }
  if (buffer.length >= 2 && (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) {
    return ".mp3";
  }

  return null;
}

/**
 * Returns a filename the STT API will accept.
 *
 * Unsupported or missing extensions (notably Telegram's `.oga` and
 * extension-less `voice/file_N`) are replaced with the extension detected from
 * the audio bytes. When the container cannot be recognized the original name is
 * kept so the failure still surfaces to the user instead of being masked.
 */
export function ensureSupportedAudioFilename(fileName: string, buffer: Buffer): string {
  if (hasSupportedAudioExtension(fileName)) {
    return fileName;
  }

  const detected = detectAudioExtension(buffer);
  if (!detected) {
    return fileName;
  }

  const withoutExtension = fileName.replace(/\.[^./\\]*$/, "");
  return `${withoutExtension || "audio"}${detected}`;
}
