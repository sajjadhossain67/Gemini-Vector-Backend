import { logger } from "../utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
//  Speech Processor
//
//  Transcribes streaming or chunked audio buffers using OpenAI Whisper.
//  Audio arrives as base64-encoded WebM/Opus chunks from the frontend.
// ─────────────────────────────────────────────────────────────────────────────

const WHISPER_API_URL =
  process.env.WHISPER_API_URL ??
  "https://api.openai.com/v1/audio/transcriptions";
const WHISPER_MODEL = process.env.WHISPER_MODEL ?? "whisper-1";

// ─────────────────────────────────────────────────────────────────────────────
//  Per-session audio accumulator
//  Raw audio chunks are buffered until a "silence / end-of-utterance" boundary
//  is detected (determined by chunk count threshold or an explicit flush).
// ─────────────────────────────────────────────────────────────────────────────

const audioBuffers = new Map<string, Buffer[]>();

/** Maximum chunks buffered before a forced transcription flush. */
const MAX_CHUNKS_BEFORE_FLUSH = 20;

export function accumulateAudioChunk(
  sessionId: string,
  base64Chunk: string,
): boolean {
  const chunk = Buffer.from(base64Chunk, "base64");

  if (!audioBuffers.has(sessionId)) {
    audioBuffers.set(sessionId, []);
  }
  audioBuffers.get(sessionId)!.push(chunk);

  const count = audioBuffers.get(sessionId)!.length;
  return count >= MAX_CHUNKS_BEFORE_FLUSH;
}

export function clearAudioBuffer(sessionId: string): void {
  audioBuffers.delete(sessionId);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Transcription
// ─────────────────────────────────────────────────────────────────────────────

export async function transcribeBuffer(
  sessionId: string,
): Promise<string | null> {
  const chunks = audioBuffers.get(sessionId);
  if (!chunks || chunks.length === 0) return null;

  const audioBuffer = Buffer.concat(chunks);
  audioBuffers.delete(sessionId);

  return transcribeAudio(audioBuffer, sessionId);
}

export async function transcribeBase64(
  sessionId: string,
  base64Audio: string,
  mimeType = "audio/webm",
): Promise<string | null> {
  const buffer = Buffer.from(base64Audio, "base64");
  return transcribeAudio(buffer, sessionId, mimeType);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Core Whisper call
// ─────────────────────────────────────────────────────────────────────────────

async function transcribeAudio(
  audioBuffer: Buffer,
  sessionId: string,
  mimeType = "audio/webm",
): Promise<string | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    logger.warn(
      { sessionId },
      "[SpeechProcessor] OPENAI_API_KEY not set — returning mock transcript",
    );
    return "My flight is delayed, find another way to London.";
  }

  if (audioBuffer.length < 100) {
    logger.debug(
      { sessionId },
      "[SpeechProcessor] Audio buffer too small to transcribe",
    );
    return null;
  }

  try {
    const form = new FormData();
    const blob = new Blob([audioBuffer], { type: mimeType });
    form.append("file", blob, "audio.webm");
    form.append("model", WHISPER_MODEL);
    form.append("language", "en");

    const res = await fetch(WHISPER_API_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Whisper API ${res.status}: ${errText}`);
    }

    const json = (await res.json()) as { text: string };
    const transcript = json.text?.trim();
    logger.info(
      { sessionId, transcript },
      "[SpeechProcessor] Transcription complete",
    );
    return transcript || null;
  } catch (err) {
    logger.error({ err, sessionId }, "[SpeechProcessor] Transcription failed");
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Voice confirmation phrase matcher
//  Used by the payment agent to verify the user said "confirm my booking".
// ─────────────────────────────────────────────────────────────────────────────

const CONFIRMATION_PHRASES = [
  "confirm my booking",
  "yes confirm",
  "confirm booking",
  "i confirm",
  "please confirm",
];

export function matchesConfirmationPhrase(transcript: string): boolean {
  const normalised = transcript.toLowerCase().trim();
  return CONFIRMATION_PHRASES.some((phrase) => normalised.includes(phrase));
}

export function matchesCancellationPhrase(transcript: string): boolean {
  const normalised = transcript.toLowerCase().trim();
  return ["cancel", "reject", "no thank you", "don't book", "stop"].some((p) =>
    normalised.includes(p),
  );
}
