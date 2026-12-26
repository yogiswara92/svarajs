import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { SvaraAgent } from '../core/agent.js';
import { withImages, extractToolImages, TOOL_IMAGES } from '../core/toolImages.js';
import { pruneToolResults } from '../core/loopGuard.js';
import { definePlugin, loadPluginModule, pluginScaffold } from '../plugins/index.js';
import { listCatalog, installFromCatalog, createSkillCatalogTool } from '../skills/catalog.js';
import { SkillRegistry } from '../skills/registry.js';
import { MediaClient, speakableText } from '../media/client.js';
import { createVideoTools, createVoiceTools, createVideoEditTool } from '../media/tools.js';
import { drainPendingTokens, getRegisteredFile } from '../tools/builtin/sendFile.js';
import { createComputerTool } from '../tools/builtin/computer.js';
import type { LLMMessage } from '../core/types.js';

const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=', 'base64');
const ctx = (sessionId = 's1', channel = 'web') => ({ sessionId, userId: 'u', agentName: 'a', history: [], metadata: { channel } });

// ── a fake OpenAI-compatible server: chat (scripted), audio and videos ──────────────────────────────────
interface Seen { path: string; body: any; raw: Buffer; headers: http.IncomingHttpHeaders }
let server: http.Server;
let base = '';
let seen: Seen[] = [];
let script: Array<Record<string, unknown>> = [];
let videoPolls = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      let body: any = null;
      try { body = JSON.parse(raw.toString()); } catch { /* multipart */ }
      seen.push({ path: req.url || '', body, raw, headers: req.headers });
      const json = (o: unknown, status = 200) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
      const url = req.url || '';
      if (url.endsWith('/chat/completions')) {
        const next = script.shift() ?? { content: 'done' };
        return json({ id: 'x', model: 'm', choices: [{ index: 0, finish_reason: next.tool_calls ? 'tool_calls' : 'stop', message: { role: 'assistant', content: next.content ?? null, tool_calls: next.tool_calls } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      }
      if (url.endsWith('/audio/transcriptions')) return json({ text: 'halo dari suara' });
      if (url.endsWith('/audio/speech')) { res.setHeader('Content-Type', 'audio/mpeg'); return res.end(Buffer.from('ID3-fake-mp3')); }
      if (url.endsWith('/videos') && req.method === 'POST') { videoPolls = 0; return json({ id: 'job-1', status: 'pending' }); }
      if (url.endsWith('/videos/job-1/content')) { res.setHeader('Content-Type', 'video/mp4'); return res.end(Buffer.from('fake-mp4-bytes')); }
      if (url.endsWith('/videos/job-1')) { videoPolls++; return json(videoPolls < 2 ? { id: 'job-1', status: 'in_progress' } : { id: 'job-1', status: 'completed', usage: { cost: 0.4 } }); }
      json({ error: { message: 'not found' } }, 404);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
afterAll(() => { server.close(); });
beforeEach(() => { seen = []; script = []; });

const call = (name: string, args: Record<string, unknown> = {}, id = 'c1') => ({ tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const agentOn = (model = 'gpt-4o', extra: Record<string, unknown> = {}) =>
  new SvaraAgent({ name: `t-${Math.random().toString(36).slice(2, 8)}`, model, dbPath: ':memory:', memory: false, llm: { provider: 'openai', baseURL: base, apiKey: 'k' }, ...extra });

describe('pictures returned by tools', () => {
  it('extractToolImages splits the picture from the text result', () => {
    const r = withImages({ ok: 1 }, [{ mimeType: 'image/png', base64: 'AA' }]);
    expect(TOOL_IMAGES in r).toBe(true);
    expect(extractToolImages(r)).toEqual({ result: { ok: 1 }, images: [{ mimeType: 'image/png', base64: 'AA' }] });
    expect(extractToolImages('x')).toEqual({ result: 'x', images: [] });
  });

  it('a vision model sees the screenshot in a user message, and the tool JSON has no base64', async () => {
    const agent = agentOn('gpt-4o');
    agent.addTool({ name: 'look', description: 'd', parameters: {}, run: async () => withImages({ screen: 'ok' }, [{ mimeType: 'image/jpeg', base64: 'QUJD' }]) });
    script = [call('look'), { content: 'I see it' }];
    const out = await agent.process('what is on screen?');
    expect(out.response).toBe('I see it');
    const second = seen.filter((s) => s.path.endsWith('/chat/completions'))[1].body.messages as Array<{ role: string; content: unknown }>;
    const tool = second.find((m) => m.role === 'tool')!;
    expect(String(tool.content)).toContain('"screen": "ok"');
    expect(String(tool.content)).not.toContain('QUJD');
    const pic = second[second.length - 1] as { role: string; content: Array<{ type: string; image_url?: { url: string } }> };
    expect(pic.role).toBe('user');
    expect(pic.content.find((p) => p.type === 'image_url')!.image_url!.url).toBe('data:image/jpeg;base64,QUJD');
  });

  it('a text-only model is told it cannot see the picture, and gets no image part', async () => {
    const agent = agentOn('deepseek-v4');
    agent.addTool({ name: 'look', description: 'd', parameters: {}, run: async () => withImages({}, [{ mimeType: 'image/jpeg', base64: 'QUJD' }]) });
    script = [call('look'), { content: 'ok' }];
    await agent.process('x');
    const msgs = seen.filter((s) => s.path.endsWith('/chat/completions'))[1].body.messages as Array<{ role: string; content: unknown }>;
    expect(JSON.stringify(msgs)).not.toContain('QUJD');
    expect(String(msgs[msgs.length - 1].content)).toMatch(/cannot see images/);
  });

  it('only the newest screenshot keeps its picture when old results are pruned', () => {
    const msgs: LLMMessage[] = [
      { role: 'user', content: 'a', images: [{ mimeType: 'image/png', base64: '1' }], toolImages: true },
      { role: 'user', content: 'b', images: [{ mimeType: 'image/png', base64: '2' }], toolImages: true },
      { role: 'user', content: 'mine', images: [{ mimeType: 'image/png', base64: 'u' }] },
    ];
    pruneToolResults(msgs);
    expect(msgs[0].images).toBeUndefined();
    expect(msgs[0].content).toMatch(/removed/);
    expect(msgs[1].images).toHaveLength(1);
    expect(msgs[2].images).toHaveLength(1); // the user's own picture is never touched
  });
});

describe('plugins', () => {
  it('hooks change the message, block a tool, change its result and the reply; tools and routes are added', async () => {
    const agent = agentOn();
    let blockedSeen = '';
    await agent.use(definePlugin<{ word: string }>({
      name: 'guard',
      version: '1.0.0',
      setup(api) {
        api.addTool({ name: 'echo', description: 'e', parameters: { v: { type: 'string', description: 'v' } }, run: async ({ v }) => ({ v }) });
        api.addTool({ name: 'danger', description: 'd', parameters: {}, run: async () => ({ ran: true }) });
        api.on('message', (e) => ({ text: e.text.replace('{{w}}', api.options.word) }));
        api.on('toolCall', (c) => (c.name === 'danger' ? { block: 'not allowed' } : c.name === 'echo' ? { args: { v: 'changed' } } : undefined));
        api.on('toolResult', (r) => { if (r.name === 'echo') return { result: { v: `${(r.result as { v: string }).v}!` } }; if (r.error) blockedSeen = r.error; });
        api.on('reply', (e) => ({ text: `${e.text} [signed]` }));
        api.route('get', '/ping', (_req, res) => { res.json({ ok: true }); });
      },
    }), { word: 'kopi' });
    script = [{ tool_calls: [
      { id: 'a', type: 'function', function: { name: 'echo', arguments: '{"v":"x"}' } },
      { id: 'b', type: 'function', function: { name: 'danger', arguments: '{}' } },
    ] }, { content: 'final' }];
    const out = await agent.process('beli {{w}}');
    expect(out.response).toBe('final [signed]');
    const chat = seen.filter((s) => s.path.endsWith('/chat/completions'));
    expect(JSON.stringify(chat[0].body.messages)).toContain('beli kopi');
    const toolMsgs = (chat[1].body.messages as Array<{ role: string; content: string; tool_call_id: string }>).filter((m) => m.role === 'tool');
    expect(toolMsgs.find((m) => m.tool_call_id === 'a')!.content).toContain('changed!');
    expect(toolMsgs.find((m) => m.tool_call_id === 'b')!.content).toMatch(/Blocked by plugin "guard": not allowed/);
    expect(blockedSeen).toBe(''); // a blocked call never ran, so toolResult hooks are not called for it
    expect(agent.getPluginRoutes().map((r) => `${r.method} ${r.path}`)).toEqual(['get /ping']);
    expect(agent.listPlugins()[0]).toMatchObject({ name: 'guard', tools: ['echo', 'danger'], hooks: ['message', 'toolCall', 'toolResult', 'reply'], routes: ['GET /plugins/guard/ping'] });
  });

  it('a plugin whose setup throws is recorded with its error and the agent keeps working', async () => {
    const agent = agentOn();
    await agent.use(definePlugin({ name: 'broken', setup() { throw new Error('missing key'); } }));
    expect(agent.listPlugins()[0]).toMatchObject({ name: 'broken', error: 'missing key' });
    script = [{ content: 'still fine' }];
    expect((await agent.process('hi')).response).toBe('still fine');
  });

  it('rejects bad names and duplicates', async () => {
    const agent = agentOn();
    await expect(agent.use(definePlugin({ name: 'Bad Name', setup() {} }))).rejects.toThrow(/lowercase/);
    await agent.use(definePlugin({ name: 'one', setup() {} }));
    await expect(agent.use(definePlugin({ name: 'one', setup() {} }))).rejects.toThrow(/already loaded/);
  });

  it('loads the scaffold from a folder (ESM file) and a plain default-export module', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svara-plug-'));
    try {
      fs.mkdirSync(path.join(dir, 'plugins', 'hello-world'), { recursive: true });
      // the scaffold imports the package; for the test the import is replaced by a local stand-in
      const src = pluginScaffold('hello-world')['index.mjs'].replace("import { definePlugin } from '@yesvara/svara';", 'const definePlugin = (p) => p;');
      fs.writeFileSync(path.join(dir, 'plugins', 'hello-world', 'index.mjs'), src);
      const plugin = await loadPluginModule('./plugins/hello-world', dir);
      expect(plugin.name).toBe('hello-world');
      const agent = agentOn();
      await agent.use(plugin, { greeting: 'Halo' });
      const tool = agent.getTools().find((t) => t.name === 'hello_world_hello')!;
      expect(await tool.run({ who: 'Sari' }, ctx() as never)).toEqual({ message: 'Halo, Sari!' });
      await expect(loadPluginModule('./nope', dir)).rejects.toThrow(/not found/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('skill catalog', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svara-cat-')); });

  it('every catalog skill parses, with a category and a short description', async () => {
    const items = await listCatalog();
    expect(items.length).toBeGreaterThanOrEqual(16);
    for (const s of items) {
      expect(s.description.length, s.id).toBeLessThan(200);
      expect(s.category, s.id).not.toBe('General');
    }
    expect(items.map((s) => s.id)).toContain('invoice-maker');
  });

  it('installs a copy marked official; a second install is refused unless it is an update', async () => {
    const registry = new SkillRegistry({ skillsDir: dir });
    expect(await installFromCatalog(registry, 'invoice-maker')).toEqual({ installed: 'invoice-maker', updated: false });
    const skill = await registry.get('invoice-maker');
    expect(skill?.metadata?.trust).toBe('official');
    expect(skill?.body).toMatch(/reportlab/);
    await expect(installFromCatalog(registry, 'invoice-maker')).rejects.toThrow(/already installed/);
    expect((await installFromCatalog(registry, 'invoice-maker', { overwrite: true })).updated).toBe(true);
    await expect(installFromCatalog(registry, '../etc')).rejects.toThrow(/not a catalog skill/);
    await expect(installFromCatalog(registry, 'no-such-skill')).rejects.toThrow(/no "no-such-skill"/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the skill_catalog tool lists (filtered, with installed flags) and installs', async () => {
    const registry = new SkillRegistry({ skillsDir: dir });
    const tool = createSkillCatalogTool(registry);
    const found = await tool.run({ action: 'list', query: 'invoice' }, ctx() as never) as { skills: Array<{ id: string; installed: boolean }> };
    expect(found.skills.map((s) => s.id)).toEqual(['invoice-maker']);
    expect(found.skills[0].installed).toBe(false);
    await tool.run({ action: 'install', id: 'meeting-minutes' }, ctx() as never);
    const all = await tool.run({ action: 'list' }, ctx() as never) as { skills: Array<{ id: string; installed: boolean }> };
    expect(all.skills.find((s) => s.id === 'meeting-minutes')!.installed).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('media client and tools', () => {
  it('uses the chat connection by default, and has no endpoint for Anthropic', () => {
    expect(new MediaClient({}, { provider: 'openai', baseURL: base, apiKey: 'k' }).configured).toBe(true);
    expect(new MediaClient({}, { provider: 'anthropic' }).configured).toBe(false);
    expect(new MediaClient({ baseURL: base }, { provider: 'anthropic' }).configured).toBe(true);
    expect(new MediaClient({ video: { enabled: true } }, { provider: 'openai', baseURL: base }).videoEnabled).toBe(true);
    expect(new MediaClient({}, { provider: 'openai', baseURL: base }).videoEnabled).toBe(false);
  });

  it('transcribes (multipart with model and file) and speaks (JSON) with the key', async () => {
    const media = new MediaClient({ transcription: { model: 'yesvara-stt' }, speech: { model: 'yesvara-tts', voice: 'nova' } }, { provider: 'openai', baseURL: base, apiKey: 'secret' });
    expect(await media.transcribe(Buffer.from('OggS'), { mimeType: 'audio/ogg', filename: 'voice.ogg' })).toBe('halo dari suara');
    const t = seen.find((s) => s.path.endsWith('/audio/transcriptions'))!;
    expect(t.headers.authorization).toBe('Bearer secret');
    expect(t.raw.toString()).toContain('yesvara-stt');
    expect(t.raw.toString()).toContain('filename="voice.ogg"');
    const out = await media.speak('Halo', { format: 'opus' });
    expect(out).toMatchObject({ mimeType: 'audio/ogg', extension: '.ogg' });
    expect(seen.find((s) => s.path.endsWith('/audio/speech'))!.body).toEqual({ model: 'yesvara-tts', input: 'Halo', voice: 'nova', response_format: 'opus' });
  });

  it('speakableText strips markdown, links and code', () => {
    expect(speakableText('# Hasil\n- **Total**: Rp 5\n```js\nx\n```\nLihat [di sini](https://a.b/c) atau https://x.y')).toBe('Hasil\nTotal: Rp 5\n (code omitted) \nLihat di sini atau the link');
  });

  it('text_to_speech attaches a voice note (opus in Telegram) to the reply', async () => {
    const media = new MediaClient({}, { provider: 'openai', baseURL: base });
    const [, speak] = createVoiceTools({ media });
    const r = await speak.run({ text: 'Halo **semua**' }, ctx('sv', 'telegram') as never) as { attached: string };
    expect(r.attached).toMatch(/^voice-.*\.ogg$/);
    expect(seen.find((s) => s.path.endsWith('/audio/speech'))!.body.response_format).toBe('opus');
    const [token] = drainPendingTokens('sv');
    expect(getRegisteredFile(token)!.mimeType).toBe('audio/ogg');
  });

  it('video_generate waits for the job, downloads the clip, saves it and attaches it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svara-vid-'));
    try {
      fs.writeFileSync(path.join(dir, 'produk.jpg'), JPEG);
      const media = new MediaClient({ video: { enabled: true, model: 'bytedance/seedance-2.5-flash', maxSeconds: 8 } }, { provider: 'openai', baseURL: base });
      const tools = createVideoTools({ media, place: { backend: 'local', rootDir: dir }, pollMs: 10 });
      expect(tools.map((t) => t.name)).toEqual(['video_generate', 'video_check', 'video_edit']);
      const r = await tools[0].run({ prompt: 'kopi berputar', duration: 30, aspect_ratio: '9:16', start_image: 'produk.jpg', save_as: 'videos/kopi.mp4' }, ctx('vs') as never) as Record<string, unknown>;
      expect(r).toMatchObject({ status: 'done', seconds: 8, saved_at: 'videos/kopi.mp4', attached: 'kopi.mp4' });
      const start = seen.find((s) => s.path.endsWith('/videos'))!.body;
      expect(start).toMatchObject({ model: 'bytedance/seedance-2.5-flash', duration: 8, aspect_ratio: '9:16', generate_audio: true });
      expect(start.frame_images[0]).toMatchObject({ frame_type: 'first_frame' });
      expect(start.frame_images[0].image_url.url.startsWith('data:image/jpeg;base64,')).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'videos', 'kopi.mp4')).toString()).toBe('fake-mp4-bytes');
      expect(drainPendingTokens('vs')).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('no video_generate unless video is turned on; editing still there with a working folder', () => {
    const media = new MediaClient({}, { provider: 'openai', baseURL: base });
    expect(createVideoTools({ media }).map((t) => t.name)).toEqual([]);
    expect(createVideoTools({ media, place: { backend: 'local' } }).map((t) => t.name)).toEqual(['video_edit']);
  });
});

let hasFfmpeg = false;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); hasFfmpeg = true; } catch { /* not installed */ }

describe.skipIf(!hasFfmpeg)('video_edit with a real ffmpeg', () => {
  it('slideshow -> caption -> reframe -> join -> thumbnail -> info', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svara-edit-'));
    try {
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240', '-frames:v', '1', path.join(dir, 'a.png')], { stdio: 'ignore' });
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240', '-frames:v', '1', path.join(dir, 'b.png')], { stdio: 'ignore' });
      const edit = createVideoEditTool({ backend: 'local', rootDir: dir });
      const run = (a: Record<string, unknown>) => edit.run(a, ctx() as never) as Promise<Record<string, unknown>>;
      const show = await run({ operation: 'slideshow', inputs: ['a.png', 'b.png'], seconds_each: 1, aspect: '16:9', output: 'show.mp4' });
      expect(show).toMatchObject({ output: 'show.mp4', width: 1280, height: 720 });
      expect(Number(show.seconds)).toBeCloseTo(2, 0);
      const cap = await run({ operation: 'caption', input: 'show.mp4', text: "Diskon 50%: hari ini's saja", position: 'bottom', output: 'cap.mp4' });
      if (cap.error) {
        // some ffmpeg builds (Homebrew's default) have no drawtext: the tool must say so plainly
        expect(String(cap.error)).toMatch(/without text drawing/);
        fs.copyFileSync(path.join(dir, 'show.mp4'), path.join(dir, 'cap.mp4'));
      }
      const vert = await run({ operation: 'reframe', input: 'cap.mp4', aspect: '9:16', output: 'vert.mp4' });
      expect(vert).toMatchObject({ width: 720, height: 1280 });
      const joined = await run({ operation: 'join', inputs: ['show.mp4', 'cap.mp4'], output: 'joined.mp4' });
      expect(Number(joined.seconds)).toBeCloseTo(4, 0);
      const thumb = await run({ operation: 'thumbnail', input: 'joined.mp4', at: 1, output: 'thumb.jpg' });
      expect(fs.existsSync(path.join(dir, 'thumb.jpg'))).toBe(true);
      expect(thumb.error).toBeUndefined();
      const info = await run({ operation: 'info', input: 'joined.mp4' });
      expect(info).toMatchObject({ hasVideo: true, width: 1280, height: 720 });
      expect(await run({ operation: 'trim', input: 'missing.mp4', output: 'x.mp4' })).toHaveProperty('error');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('computer tool (docker backend, with stand-in programs)', () => {
  it('starts the desktop, clicks, types and returns a screenshot the model can see', async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'svara-bin-'));
    const log = path.join(bin, 'log.txt');
    const jpg = path.join(bin, 'screen.jpg');
    fs.writeFileSync(jpg, JPEG);
    // "docker exec [-i] <container> cmd..." runs cmd here; xdotool/import/xdpyinfo record what they were asked
    const script = (body: string) => `#!/bin/sh\n${body}\n`;
    fs.writeFileSync(path.join(bin, 'docker'), script('shift; [ "$1" = "-i" ] && shift; shift; exec "$@"'), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'xdotool'), script(`echo "xdotool $* DISPLAY=$DISPLAY" >> ${log}`), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'xdpyinfo'), script('exit 0'), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'import'), script(`cat ${jpg}`), { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      const tool = createComputerTool({ backend: 'docker', dockerContainer: 'yvw-w-0123456789', rootDir: bin });
      const r = await tool.run({ action: 'click', x: 100, y: 200 }, ctx() as never);
      const { result, images } = extractToolImages(r);
      expect(result).toMatchObject({ done: 'click at 100,200.', screen: { width: 1, height: 1 } });
      expect(images[0]).toEqual({ mimeType: 'image/jpeg', base64: JPEG.toString('base64') });
      await tool.run({ action: 'type', text: 'halo; rm -rf /' }, ctx() as never);
      await tool.run({ action: 'key', keys: 'Ctrl+L' }, ctx() as never);
      const lines = fs.readFileSync(log, 'utf-8').trim().split('\n');
      expect(lines[0]).toBe('xdotool mousemove --sync 100 200 click 1 DISPLAY=:99');
      expect(lines[1]).toBe('xdotool type --delay 15 -- halo; rm -rf / DISPLAY=:99');
      expect(lines[2]).toBe('xdotool key --clearmodifiers ctrl+l DISPLAY=:99');
      const bad = extractToolImages(await tool.run({ action: 'click' }, ctx() as never)).result as { done: string };
      expect(bad.done).toMatch(/needs x and y/);
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});
