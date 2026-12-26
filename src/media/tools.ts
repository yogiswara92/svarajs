/**
 * @module media/tools
 * SvaraJS - voice and video tools
 *
 * - transcribe_audio: a recording in the agent's folder -> text
 * - text_to_speech: text -> an audio file attached to the reply (a voice note in Telegram/WhatsApp)
 * - video_generate / video_check: a short clip from a prompt (and optionally a start picture), saved and attached
 * - video_edit: ffmpeg operations (trim, join, music, subtitles, captions, reframe, speed, slideshow, thumbnail, info)
 *
 * Files are read from and written to where the agent works: its own folder or its sandbox container.
 */

import path from 'path';
import type { Tool } from '../types.js';
import { MediaClient, MediaError, speakableText, type VideoJob } from './client.js';
import { execIn, hasProgram, type WorkPlace } from './exec.js';
import { attachBuffer, readAgentFile, writeAgentFile, mimeTypeOf } from '../tools/builtin/sendFile.js';

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES = 60 * 1024 * 1024;
const POLL_MS = 8_000;
const WAIT_MS = 9 * 60_000;
const DONE = new Set(['completed', 'succeeded', 'success']);
const FAILED = new Set(['failed', 'error', 'cancelled', 'canceled', 'expired']);

const fail = (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');

export interface MediaToolOptions {
  media: MediaClient;
  /** Where the agent's files are. Without it files go only to the reply (nothing is saved for later edits). */
  place?: WorkPlace;
  /** How often a running video job is checked (tests). @default 8000 */
  pollMs?: number;
}

export function createVoiceTools(opts: MediaToolOptions): Tool[] {
  const { media } = opts;
  const place = opts.place ?? { backend: 'local' as const };

  const transcribe: Tool = {
    name: 'transcribe_audio',
    description: 'Turn a recording in your working folder (voice note, call, meeting: ogg, mp3, m4a, wav, webm) into text.',
    parameters: {
      path: { type: 'string', description: 'Path of the audio file', required: true },
      language: { type: 'string', description: 'Language code if known, e.g. "id" or "en"' },
    },
    timeout: 200_000,
    async run({ path: p, language }) {
      try {
        const audio = await readAgentFile(place, String(p), MAX_AUDIO_BYTES);
        const name = path.posix.basename(String(p));
        const text = await media.transcribe(audio, { filename: name, mimeType: mimeTypeOf(name) ?? 'audio/mpeg', language: language ? String(language) : undefined });
        return { text: text || '(no speech found)' };
      } catch (err) { return fail(err); }
    },
  };

  const speak: Tool = {
    name: 'text_to_speech',
    description:
      'Read a text aloud and attach the audio to your reply (a voice note in Telegram/WhatsApp, a player in the web chat). '
      + 'Use when the user asks for a voice message, narration or a voice-over. Keep it under ~1,500 characters per call.',
    parameters: {
      text: { type: 'string', description: 'What to say, written as it should be spoken', required: true },
      voice: { type: 'string', description: 'Voice name (e.g. alloy, nova, shimmer, onyx, echo, fable)' },
      save_as: { type: 'string', description: 'Also save it in the working folder under this path (e.g. voiceover.mp3), to use it in a video' },
    },
    timeout: 200_000,
    async run({ text, voice, save_as }, ctx) {
      try {
        const spoken = speakableText(String(text), 4000);
        if (!spoken) return { error: 'Nothing to read aloud.' };
        const format = save_as ? 'mp3' : (['telegram', 'whatsapp'].includes(String(ctx.metadata?.channel)) ? 'opus' : 'mp3');
        const out = await media.speak(spoken, { voice: voice ? String(voice) : undefined, format });
        const filename = `voice-${stamp()}${out.extension}`;
        let saved: string | undefined;
        if (save_as) saved = await writeAgentFile(place, String(save_as), out.audio);
        await attachBuffer(ctx.sessionId, out.audio, filename, { mimeType: out.mimeType });
        return { attached: filename, bytes: out.audio.length, ...(saved ? { saved: String(save_as) } : {}) };
      } catch (err) { return fail(err); }
    },
  };

  return [transcribe, speak];
}

export function createVideoTools(opts: MediaToolOptions): Tool[] {
  const { media } = opts;
  const place = opts.place;
  const tools: Tool[] = [];

  if (media.videoEnabled) {
    const finish = async (job: VideoJob, sessionId: string, saveAs?: string) => {
      const { data, mimeType } = await media.videoContent(job.id);
      if (data.length > MAX_VIDEO_BYTES) throw new MediaError(`The video is ${Math.round(data.length / 1e6)} MB, too large to send.`);
      const filename = saveAs ? path.posix.basename(saveAs) : `video-${stamp()}.mp4`;
      const target = saveAs || `videos/${filename}`;
      let saved: string | undefined;
      if (place) saved = await writeAgentFile(place, target, data).then(() => target).catch(() => undefined);
      await attachBuffer(sessionId, data, filename, { mimeType });
      return { status: 'done', attached: filename, bytes: data.length, ...(saved ? { saved_at: saved } : {}), cost: job.usage?.cost ?? job.usage?.billed_cost_usd };
    };

    const waitFor = async (id: string, sessionId: string, saveAs?: string) => {
      const until = Date.now() + WAIT_MS;
      let job: VideoJob = { id, status: 'pending' };
      while (Date.now() < until) {
        job = await media.getVideo(id);
        const status = String(job.status || '').toLowerCase();
        if (DONE.has(status)) return finish(job, sessionId, saveAs);
        if (FAILED.has(status)) return { status, error: typeof job.error === 'string' ? job.error : JSON.stringify(job.error ?? 'The video model could not make this clip.') };
        await sleep(opts.pollMs ?? POLL_MS);
      }
      return { status: 'still_working', job_id: id, note: 'The clip is not ready yet. Call video_check with this job_id in a minute; it will not be charged twice.' };
    };

    tools.push({
      name: 'video_generate',
      description:
        `Make a short video clip with an AI video model (up to ${media.maxVideoSeconds} s) from a text prompt, optionally starting from a picture `
        + '(a product photo, a frame). Costs real money per second of video: unless the user already asked for this exact clip, tell them '
        + 'the length and ask before calling. Describe subject, action, camera and mood in the prompt. The clip is saved and attached to your reply. '
        + 'For a longer video, make several clips and join them with video_edit.',
      parameters: {
        prompt: { type: 'string', description: 'What happens in the clip: subject, action, setting, camera movement, style', required: true },
        duration: { type: 'number', description: `Seconds (2-${media.maxVideoSeconds}). Default 5` },
        aspect_ratio: { type: 'string', description: 'Shape of the video', enum: ['16:9', '9:16', '1:1'] },
        start_image: { type: 'string', description: 'Path of a picture in the working folder to start from (optional)' },
        end_image: { type: 'string', description: 'Path of a picture to end on (optional, not every model supports it)' },
        sound: { type: 'boolean', description: 'Ask the model for sound too (when it supports it). Default true' },
        save_as: { type: 'string', description: 'Path to save the clip at, e.g. videos/intro.mp4' },
      },
      timeout: WAIT_MS + 120_000,
      async run(args, ctx) {
        try {
          const duration = Math.max(2, Math.min(media.maxVideoSeconds, Math.round(Number(args.duration) || 5)));
          const frames: NonNullable<Parameters<MediaClient['createVideo']>[0]['frame_images']> = [];
          for (const [key, frameType] of [['start_image', 'first_frame'], ['end_image', 'last_frame']] as const) {
            if (!args[key]) continue;
            if (!place) return { error: 'Pictures can only be used when the agent has a working folder (turn on Files).' };
            const name = String(args[key]);
            const bytes = await readAgentFile(place, name, 10 * 1024 * 1024);
            const mime = mimeTypeOf(name) ?? 'image/png';
            frames.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` }, frame_type: frameType });
          }
          const job = await media.createVideo({
            prompt: String(args.prompt).slice(0, 3800),
            duration,
            ...(args.aspect_ratio ? { aspect_ratio: String(args.aspect_ratio) } : {}),
            ...(frames.length ? { frame_images: frames } : {}),
            generate_audio: args.sound !== false,
          });
          return { job_id: job.id, seconds: duration, ...(await waitFor(job.id, ctx.sessionId, args.save_as ? String(args.save_as) : undefined)) };
        } catch (err) { return fail(err); }
      },
    });

    tools.push({
      name: 'video_check',
      description: 'Check a video clip that video_generate started but was not ready yet; when it is done it is saved and attached.',
      parameters: {
        job_id: { type: 'string', description: 'The job_id video_generate returned', required: true },
        save_as: { type: 'string', description: 'Path to save the clip at' },
      },
      timeout: WAIT_MS + 120_000,
      async run({ job_id, save_as }, ctx) {
        try { return await waitFor(String(job_id), ctx.sessionId, save_as ? String(save_as) : undefined); } catch (err) { return fail(err); }
      },
    });
  }

  if (place) tools.push(createVideoEditTool(place));
  return tools;
}

// ── Editing (ffmpeg) ───────────────────────────────────────────────────────────────────────────

const FONTS = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/Library/Fonts/Arial.ttf',
  'C:/Windows/Fonts/arialbd.ttf',
];
const SIZES: Record<string, [number, number]> = { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [1080, 1080], '4:5': [1080, 1350] };

/** Text for ffmpeg's drawtext, which treats \ : ' % as special. */
function drawtextEscape(text: string): string {
  return text.replace(/\\/g, '\\\\\\\\').replace(/:/g, '\\:').replace(/'/g, '\u2019').replace(/%/g, '\\%');
}

function list(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  return String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

export function createVideoEditTool(place: WorkPlace): Tool {
  const run = async (argv: string[], timeout = 540_000) => {
    const r = await execIn(place, argv, { timeout, maxBytes: 2_000_000 });
    if (r.exitCode !== 0) {
      const tail = r.stderr.split('\n').filter((l) => l.trim()).slice(-6).join('\n');
      throw new Error(`ffmpeg failed: ${tail || `exit ${r.exitCode}`}`);
    }
    return r;
  };
  const probe = async (file: string) => {
    const r = await execIn(place, ['ffprobe', '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 60_000 });
    if (r.exitCode !== 0) throw new Error(`Cannot read ${file}: ${r.stderr.split('\n').pop() || 'not a media file'}`);
    const info = JSON.parse(r.stdout.toString() || '{}') as { format?: { duration?: string; size?: string }; streams?: Array<{ codec_type: string; width?: number; height?: number; codec_name?: string }> };
    const video = info.streams?.find((s) => s.codec_type === 'video');
    return {
      duration: Number(info.format?.duration || 0),
      width: video?.width, height: video?.height,
      hasAudio: !!info.streams?.some((s) => s.codec_type === 'audio'),
      hasVideo: !!video,
      bytes: Number(info.format?.size || 0),
    };
  };
  const out = (o: unknown, fallback: string) => String(o || fallback);
  let filters: string | null = null;
  const hasFilter = async (name: string) => {
    if (filters === null) filters = (await execIn(place, ['ffmpeg', '-hide_banner', '-filters'], { timeout: 30_000 }).catch(() => null))?.stdout.toString() ?? '';
    return new RegExp(`\\s${name}\\s`).test(filters);
  };
  let font: string | null | undefined;
  const fontFile = async () => {
    if (font !== undefined) return font;
    const r = await execIn(place, ['sh', '-c', 'for f in "$@"; do [ -f "$f" ] && { echo "$f"; exit 0; }; done; exit 1', 'sh', ...FONTS], { timeout: 15_000 }).catch(() => null);
    font = r && r.exitCode === 0 ? r.stdout.toString().trim() : null;
    return font;
  };
  const enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];

  return {
    name: 'video_edit',
    description:
      'Edit video and audio files in your working folder with ffmpeg. Operations: info (length, size, audio), trim, join (clips one after '
      + 'another), add_audio (music or a voice-over: replace or mix), subtitles (burn an .srt in), caption (text on screen), reframe (to 16:9, '
      + '9:16, 1:1 or 4:5 by crop or pad), speed, extract_audio (mp3), slideshow (pictures to a video), thumbnail (a picture from a moment). '
      + 'The result is written to `output`; pass it to send_file to give it to the user.',
    parameters: {
      operation: { type: 'string', description: 'What to do', required: true, enum: ['info', 'trim', 'join', 'add_audio', 'subtitles', 'caption', 'reframe', 'speed', 'extract_audio', 'slideshow', 'thumbnail'] },
      input: { type: 'string', description: 'The video (or audio) file to work on' },
      inputs: { type: 'array', description: 'join: the clips in order; slideshow: the pictures in order' },
      output: { type: 'string', description: 'Path for the result, e.g. videos/final.mp4' },
      start: { type: 'number', description: 'trim/caption: start second' },
      end: { type: 'number', description: 'trim/caption: end second' },
      audio: { type: 'string', description: 'add_audio: the music/voice file' },
      mode: { type: 'string', description: 'add_audio: replace or mix (default mix). reframe: crop or pad (default crop)' },
      volume: { type: 'number', description: 'add_audio: volume of the added audio, 0.1-2 (default 1; music under speech: 0.25)' },
      srt: { type: 'string', description: 'subtitles: path of an .srt file' },
      text: { type: 'string', description: 'caption: the text' },
      position: { type: 'string', description: 'caption: top, center or bottom (default bottom)' },
      aspect: { type: 'string', description: 'reframe/join/slideshow: 16:9, 9:16, 1:1 or 4:5' },
      factor: { type: 'number', description: 'speed: 0.5 = half speed, 2 = double' },
      seconds_each: { type: 'number', description: 'slideshow: seconds per picture (default 3)' },
      at: { type: 'number', description: 'thumbnail: the second to take it from (default 1)' },
    },
    timeout: 600_000,
    async run(a) {
      try {
        if (!(await hasProgram(place, 'ffmpeg'))) return { error: 'ffmpeg is not installed where this agent works. Install it (e.g. apt install ffmpeg) or ask the administrator.' };
        const op = String(a.operation);
        const input = a.input ? String(a.input) : '';
        const need = (v: unknown, what: string) => { if (!v) throw new Error(`${op} needs ${what}.`); return String(v); };

        if (op === 'info') return await probe(need(input, 'input'));

        const output = (ext: string) => out(a.output, `videos/${op}-${stamp()}.${ext}`);
        let target: string;
        switch (op) {
          case 'trim': {
            target = output('mp4');
            const start = Math.max(0, Number(a.start) || 0);
            const args = ['ffmpeg', '-y', '-ss', String(start), '-i', need(input, 'input')];
            if (a.end !== undefined) args.push('-t', String(Math.max(0.1, Number(a.end) - start)));
            await run([...args, ...enc, '-c:a', 'aac', target]);
            break;
          }
          case 'join': {
            const clips = list(a.inputs);
            if (clips.length < 2) throw new Error('join needs at least two clips in inputs.');
            target = output('mp4');
            const infos = await Promise.all(clips.map(probe));
            const [w, h] = SIZES[String(a.aspect)] ?? [infos[0].width ?? 1280, infos[0].height ?? 720];
            const withAudio = infos.every((i) => i.hasAudio);
            const parts = clips.map((_, i) => `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`);
            const chain = clips.map((_, i) => `[v${i}]${withAudio ? `[${i}:a]` : ''}`).join('');
            const filter = `${parts.join(';')};${chain}concat=n=${clips.length}:v=1:a=${withAudio ? 1 : 0}[v]${withAudio ? '[a]' : ''}`;
            await run(['ffmpeg', '-y', ...clips.flatMap((c) => ['-i', c]), '-filter_complex', filter, '-map', '[v]', ...(withAudio ? ['-map', '[a]', '-c:a', 'aac'] : []), ...enc, target]);
            if (!withAudio && infos.some((i) => i.hasAudio)) return { output: target, note: 'Some clips had no sound, so the joined video has none. Add music or a voice-over with add_audio.' };
            break;
          }
          case 'add_audio': {
            target = output('mp4');
            const video = need(input, 'input');
            const audio = need(a.audio, 'audio');
            const vol = Math.max(0.05, Math.min(2, Number(a.volume) || 1));
            const info = await probe(video);
            if (a.mode === 'replace' || !info.hasAudio) {
              await run(['ffmpeg', '-y', '-i', video, '-i', audio, '-filter_complex', `[1:a]volume=${vol}[a]`, '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-shortest', target]);
            } else {
              await run(['ffmpeg', '-y', '-i', video, '-i', audio, '-filter_complex', `[1:a]volume=${vol}[b];[0:a][b]amix=inputs=2:duration=first:dropout_transition=2[a]`, '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', target]);
            }
            break;
          }
          case 'subtitles': {
            if (!(await hasFilter('subtitles'))) return { error: 'This ffmpeg was built without subtitle support (libass). Use caption for short texts, or install a full ffmpeg.' };
            target = output('mp4');
            const srt = need(a.srt, 'srt').replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
            await run(['ffmpeg', '-y', '-i', need(input, 'input'), '-vf', `subtitles='${srt}':force_style='FontName=DejaVu Sans,FontSize=18,Outline=2'`, ...enc, '-c:a', 'copy', target]);
            break;
          }
          case 'caption': {
            if (!(await hasFilter('drawtext'))) return { error: 'This ffmpeg was built without text drawing (drawtext/freetype). Install a full ffmpeg build to add captions.' };
            target = output('mp4');
            const ff = await fontFile();
            const y = a.position === 'top' ? 'h*0.08' : a.position === 'center' ? '(h-text_h)/2' : 'h-text_h-h*0.08';
            const when = a.start !== undefined || a.end !== undefined ? `:enable='between(t,${Number(a.start) || 0},${a.end !== undefined ? Number(a.end) : 1e6})'` : '';
            const draw = `drawtext=${ff ? `fontfile='${ff}':` : ''}text='${drawtextEscape(need(a.text, 'text'))}':fontcolor=white:fontsize=h/18:borderw=3:bordercolor=black@0.8:x=(w-text_w)/2:y=${y}${when}`;
            await run(['ffmpeg', '-y', '-i', need(input, 'input'), '-vf', draw, ...enc, '-c:a', 'copy', target]);
            break;
          }
          case 'reframe': {
            target = output('mp4');
            const [w, h] = SIZES[need(a.aspect, 'aspect')] ?? (() => { throw new Error('aspect must be 16:9, 9:16, 1:1 or 4:5.'); })();
            const vf = a.mode === 'pad'
              ? `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`
              : `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`;
            await run(['ffmpeg', '-y', '-i', need(input, 'input'), '-vf', vf, ...enc, '-c:a', 'copy', target]);
            break;
          }
          case 'speed': {
            target = output('mp4');
            const f = Math.max(0.25, Math.min(4, Number(a.factor) || 1));
            const video = need(input, 'input');
            const info = await probe(video);
            const tempo = (x: number): string => (x > 2 ? `atempo=2,${tempo(x / 2)}` : x < 0.5 ? `atempo=0.5,${tempo(x / 0.5)}` : `atempo=${x}`);
            await run(['ffmpeg', '-y', '-i', video, '-filter_complex', `[0:v]setpts=PTS/${f}[v]${info.hasAudio ? `;[0:a]${tempo(f)}[a]` : ''}`, '-map', '[v]', ...(info.hasAudio ? ['-map', '[a]', '-c:a', 'aac'] : []), ...enc, target]);
            break;
          }
          case 'extract_audio': {
            target = output('mp3');
            await run(['ffmpeg', '-y', '-i', need(input, 'input'), '-vn', '-c:a', 'libmp3lame', '-q:a', '3', target]);
            break;
          }
          case 'slideshow': {
            const pics = list(a.inputs);
            if (!pics.length) throw new Error('slideshow needs the pictures in inputs.');
            target = output('mp4');
            const each = Math.max(0.5, Math.min(20, Number(a.seconds_each) || 3));
            const [w, h] = SIZES[String(a.aspect)] ?? SIZES['16:9'];
            const parts = pics.map((_, i) => `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`);
            const filter = `${parts.join(';')};${pics.map((_, i) => `[v${i}]`).join('')}concat=n=${pics.length}:v=1:a=0[v]`;
            await run(['ffmpeg', '-y', ...pics.flatMap((p) => ['-loop', '1', '-t', String(each), '-i', p]), '-filter_complex', filter, '-map', '[v]', ...enc, target]);
            break;
          }
          case 'thumbnail': {
            target = output('jpg');
            await run(['ffmpeg', '-y', '-ss', String(Math.max(0, Number(a.at) || 1)), '-i', need(input, 'input'), '-frames:v', '1', '-q:v', '3', target], 120_000);
            break;
          }
          default:
            return { error: `Unknown operation "${op}".` };
        }
        const info = await probe(target).catch(() => null);
        return { output: target, ...(info ? { seconds: Math.round(info.duration * 10) / 10, width: info.width, height: info.height } : {}), next: 'Call send_file with this path to give it to the user.' };
      } catch (err) { return fail(err); }
    },
  };
}
