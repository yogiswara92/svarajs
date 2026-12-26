/**
 * @module media/client
 * SvaraJS - speech-to-text, text-to-speech and video generation over OpenAI-shaped HTTP endpoints
 *
 * - `POST {base}/audio/transcriptions` (multipart: file, model) -> `{ text }`
 * - `POST {base}/audio/speech` (JSON: model, input, voice, response_format) -> audio bytes
 * - `POST {base}/videos` -> `{ id, status }`, `GET {base}/videos/:id`, `GET {base}/videos/:id/content` (OpenRouter shape)
 *
 * OpenAI serves the first two as is; a hosting platform (Yesvara) can serve all three behind one key. The endpoint
 * defaults to the chat model's own connection when that is OpenAI-compatible, so a working chat key is usually enough.
 */

export interface MediaSettings {
  /** OpenAI-compatible base URL for audio and video. Defaults to the chat model's base URL (OpenAI-compatible providers). */
  baseURL?: string;
  apiKey?: string;
  /** Name of an environment variable holding the key, used when `apiKey` is not set. */
  apiKeyEnv?: string;
  transcription?: { model?: string; language?: string };
  speech?: { model?: string; voice?: string };
  video?: {
    /** Video generation costs real money per second: off unless turned on. */
    enabled?: boolean;
    model?: string;
    /** Longest clip one call may ask for. @default 10 */
    maxSeconds?: number;
  };
}

export interface MediaFallback {
  provider?: string;
  baseURL?: string;
  apiKey?: string;
}

export class MediaError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = 'MediaError';
  }
}

const OPENAI_BASE = 'https://api.openai.com/v1';

export interface VideoRequest {
  prompt: string;
  model?: string;
  duration?: number;
  aspect_ratio?: string;
  resolution?: string;
  generate_audio?: boolean;
  /** Start (and optionally end) frame pictures, as data: or https: URLs. */
  frame_images?: Array<{ type: 'image_url'; image_url: { url: string }; frame_type: 'first_frame' | 'last_frame' }>;
}

export interface VideoJob {
  id: string;
  status: string;
  error?: unknown;
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

export class MediaClient {
  private readonly base: string | null;
  private readonly key: string | undefined;

  constructor(readonly settings: MediaSettings = {}, fallback: MediaFallback = {}) {
    const ownKey = settings.apiKey || (settings.apiKeyEnv ? process.env[settings.apiKeyEnv] : undefined);
    if (settings.baseURL) {
      this.base = settings.baseURL.replace(/\/+$/, '');
      this.key = ownKey ?? fallback.apiKey;
    } else if (!fallback.provider || fallback.provider === 'openai' || fallback.provider === 'groq') {
      this.base = (fallback.baseURL || (fallback.provider === 'groq' ? 'https://api.groq.com/openai/v1' : OPENAI_BASE)).replace(/\/+$/, '');
      this.key = ownKey ?? fallback.apiKey ?? (this.base === OPENAI_BASE ? process.env.OPENAI_API_KEY : undefined);
    } else {
      // Anthropic and Ollama have no audio/video endpoints: only an explicit media.baseURL helps
      this.base = null;
      this.key = ownKey;
    }
  }

  /** Is there an endpoint to talk to at all? (Whether it serves audio/video is only known on the first call.) */
  get configured(): boolean {
    return !!this.base;
  }

  get videoEnabled(): boolean {
    return this.configured && this.settings.video?.enabled === true;
  }

  get maxVideoSeconds(): number {
    return Math.max(2, Math.min(60, Number(this.settings.video?.maxSeconds) || 10));
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...(this.key ? { Authorization: `Bearer ${this.key}` } : {}), ...extra };
  }

  private need(): string {
    if (!this.base) throw new MediaError('No audio/video endpoint is set up. Set media.baseURL (an OpenAI-compatible API) in the settings.');
    return this.base;
  }

  private async fail(res: Response, what: string): Promise<never> {
    const text = await res.text().catch(() => '');
    let message = text.slice(0, 400);
    try { message = JSON.parse(text)?.error?.message || message; } catch { /* not JSON */ }
    throw new MediaError(`${what} failed (${res.status}): ${message || res.statusText}`, res.status);
  }

  /** Speech to text. `mimeType`/`filename` tell the endpoint the format (ogg/opus voice notes, mp3, m4a, wav...). */
  async transcribe(audio: Buffer, opts: { mimeType?: string; filename?: string; language?: string } = {}): Promise<string> {
    const base = this.need();
    const form = new FormData();
    form.append('file', new Blob([audio], { type: opts.mimeType || 'audio/ogg' }), opts.filename || 'voice.ogg');
    form.append('model', this.settings.transcription?.model || 'whisper-1');
    const language = opts.language || this.settings.transcription?.language;
    if (language) form.append('language', language);
    const res = await fetch(`${base}/audio/transcriptions`, { method: 'POST', headers: this.headers(), body: form, signal: AbortSignal.timeout(180_000) });
    if (!res.ok) await this.fail(res, 'Transcription');
    const data = await res.json().catch(() => ({})) as { text?: string };
    return String(data.text ?? '').trim();
  }

  /**
   * Text to speech. `format: 'opus'` gives an OGG/Opus file, which Telegram and WhatsApp play as a voice note;
   * 'mp3' plays everywhere else.
   */
  async speak(text: string, opts: { voice?: string; format?: 'opus' | 'mp3' | 'wav' } = {}): Promise<{ audio: Buffer; mimeType: string; extension: string }> {
    const base = this.need();
    const format = opts.format ?? 'mp3';
    const res = await fetch(`${base}/audio/speech`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model: this.settings.speech?.model || 'gpt-4o-mini-tts',
        input: text,
        voice: opts.voice || this.settings.speech?.voice || 'alloy',
        response_format: format,
      }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) await this.fail(res, 'Speech');
    const audio = Buffer.from(await res.arrayBuffer());
    if (!audio.length) throw new MediaError('Speech returned no audio.');
    const types = { opus: ['audio/ogg', '.ogg'], mp3: ['audio/mpeg', '.mp3'], wav: ['audio/wav', '.wav'] } as const;
    return { audio, mimeType: types[format][0], extension: types[format][1] };
  }

  async createVideo(req: VideoRequest): Promise<VideoJob> {
    const base = this.need();
    const res = await fetch(`${base}/videos`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ...req, model: req.model || this.settings.video?.model }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) await this.fail(res, 'Starting the video');
    const job = await res.json() as VideoJob;
    if (!job?.id) throw new MediaError('The video service did not return a job id.');
    return job;
  }

  async getVideo(id: string): Promise<VideoJob> {
    const base = this.need();
    const res = await fetch(`${base}/videos/${encodeURIComponent(id)}`, { headers: this.headers(), signal: AbortSignal.timeout(60_000) });
    if (!res.ok) await this.fail(res, 'Checking the video');
    return await res.json() as VideoJob;
  }

  async videoContent(id: string): Promise<{ data: Buffer; mimeType: string }> {
    const base = this.need();
    const res = await fetch(`${base}/videos/${encodeURIComponent(id)}/content`, { headers: this.headers(), signal: AbortSignal.timeout(300_000) });
    if (!res.ok) await this.fail(res, 'Downloading the video');
    return { data: Buffer.from(await res.arrayBuffer()), mimeType: res.headers.get('content-type') || 'video/mp4' };
  }
}

/** Plain text for reading aloud: no markdown symbols, links as their label, short enough for one voice note. */
export function speakableText(text: string, maxChars = 1500): string {
  let t = text
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'the link')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\|.*\|\s*$/gm, '')
    .replace(/[*_~>#|]/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (t.length > maxChars) {
    const cut = t.slice(0, maxChars);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('\n'));
    t = (end > maxChars * 0.5 ? cut.slice(0, end + 1) : cut).trim();
  }
  return t;
}
