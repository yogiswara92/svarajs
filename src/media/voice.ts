/**
 * @module media/voice
 * SvaraJS - voice messages in channels
 *
 * A voice note that comes in is transcribed and reaches the agent as text (with a marker, so it knows it was spoken).
 * Whether the answer also goes out as a voice note depends on `voice.reply`:
 * - 'auto' (default): answer by voice when the user spoke
 * - 'always': every answer also as a voice note
 * - 'never': text only
 * The text answer is always sent too, so links, numbers and lists are never lost.
 */

import type { MediaClient } from './client.js';
import { speakableText } from './client.js';

export interface VoiceSettings {
  /** Turn incoming voice notes into text. @default true */
  transcribe?: boolean;
  /** When to answer with a voice note as well. @default 'auto' */
  reply?: 'auto' | 'always' | 'never';
  /** Voice for spoken answers (provider voice name, e.g. alloy, nova). */
  voice?: string;
  /** Language hint for transcription, e.g. "id". */
  language?: string;
}

export const VOICE_MARK = '[Voice message from the user, transcribed]';

/** Text the agent receives for a voice note: the transcript, marked as spoken, plus any caption. */
export function voiceMessageText(transcript: string, caption = ''): string {
  const said = transcript.trim() || '(no words could be made out)';
  return [caption.trim(), `${VOICE_MARK}\n${said}`].filter(Boolean).join('\n\n');
}

export async function transcribeVoice(
  media: MediaClient,
  voice: VoiceSettings,
  audio: Buffer,
  opts: { mimeType?: string; filename?: string },
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  if (voice.transcribe === false) return { ok: false, reason: 'off' };
  if (!media.configured) return { ok: false, reason: 'no-endpoint' };
  try {
    const text = await media.transcribe(audio, { ...opts, language: voice.language });
    return { ok: true, text };
  } catch (err) {
    console.error('[@yesvara/svara] voice transcription failed:', (err as Error).message);
    return { ok: false, reason: (err as Error).message };
  }
}

/** Should this answer also go out as a voice note? */
export function wantsVoiceReply(voice: VoiceSettings, userSpoke: boolean): boolean {
  const mode = voice.reply ?? 'auto';
  return mode === 'always' || (mode === 'auto' && userSpoke);
}

/** The spoken version of an answer as OGG/Opus (a voice note in Telegram and WhatsApp), or null when it cannot be made. */
export async function voiceNoteFor(media: MediaClient, voice: VoiceSettings, answer: string): Promise<Buffer | null> {
  const text = speakableText(answer);
  if (!text || !media.configured) return null;
  try {
    const out = await media.speak(text, { voice: voice.voice, format: 'opus' });
    return out.audio;
  } catch (err) {
    console.error('[@yesvara/svara] voice reply failed:', (err as Error).message);
    return null;
  }
}
