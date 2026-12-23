import { describe, it, expect, vi, afterEach } from 'vitest';
import { createWebTools } from '../tools/builtin/web.js';

const ctx = { sessionId: 's1', userId: 'u1', agentName: 'ardi', history: [], metadata: {} };

describe('web tools: yesvara provider', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('adds web_research and sends the person, the chat and the plan to Yesvara Web', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ text: '[1] passage', sources: [{ id: 1, title: 'T', url: 'https://example.com/' }], from_cache: true }) });
    vi.stubGlobal('fetch', fetchMock);
    const tools = createWebTools({ yesvaraToken: 'tok', yesvaraUrl: 'https://web.test/', yesvaraTier: 'small' });
    expect(tools.map((t) => t.name)).toEqual(['web_fetch', 'web_search', 'web_research']);
    const out = await tools[2].run({ question: 'borobudur' }, ctx) as any;
    expect(out).toEqual({ text: '[1] passage', sources: [{ n: 1, title: 'T', url: 'https://example.com/' }], fromCache: true });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://web.test/v1/research');
    expect(JSON.parse(init.body)).toMatchObject({ q: 'borobudur', format: 'text' });
    expect(init.headers).toMatchObject({ Authorization: 'Bearer tok', 'x-user-id': 'u1', 'x-session-id': 'ardi:s1', 'x-user-tier': 'small' });
  });

  it('web_search and web_fetch go through the service and keep their usual shape', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [{ title: 'A', url: 'https://a.test/', snippet: 's' }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ url: 'https://a.test/', title: 'A', markdown: 'hello' }) });
    vi.stubGlobal('fetch', fetchMock);
    const [webFetch, webSearch] = createWebTools({ yesvaraToken: 'tok' });
    expect(await webSearch.run({ query: 'x', limit: 3 }, ctx)).toEqual({ results: [{ title: 'A', url: 'https://a.test/', snippet: 's' }] });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ q: 'x', n: 3 });
    expect(await webFetch.run({ url: 'https://a.test/' }, ctx)).toMatchObject({ url: 'https://a.test/', title: 'A', content: 'hello', truncated: false });
  });

  it('reports the service error instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({ error: 'Daily web limit reached' }) }));
    const tools = createWebTools({ yesvaraToken: 'tok' });
    expect(await tools[2].run({ question: 'x' }, ctx)).toEqual({ error: 'Web research failed: Daily web limit reached' });
  });

  it('without a token the tools are unchanged', () => {
    expect(createWebTools({ yesvaraToken: '' }).map((t) => t.name)).toEqual(['web_fetch', 'web_search']);
  });
});
