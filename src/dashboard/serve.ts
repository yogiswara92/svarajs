/**
 * @module dashboard/serve
 * SvaraJS - mounts the bundled dashboard SPA + its config API onto a SvaraApp.
 *
 * CLI-internal: only reached via `svara start` (src/runtime/standalone.ts).
 * Not part of the public package API - the dashboard build (`dashboard/dist/`)
 * is a sibling of `dist/` in the published package, resolved relative to this
 * file's own location at runtime.
 *
 * Static assets are served without auth (just JS/HTML/CSS). The `/api/*`
 * routes are bearer-token protected when a token is configured - the SPA
 * asks for it once and keeps it in localStorage.
 *
 * Every async handler goes through `asyncRoute()` - Express 4 does not
 * auto-catch a rejected promise from an async handler, so an unhandled
 * throw (e.g. LearningMemory.setRaw rejecting dangerous content) would
 * otherwise crash the whole process instead of just failing the request.
 */

import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import fs from 'fs';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { SvaraApp } from '../app/index.js';
import type { SvaraAgent } from '../core/agent.js';
import type { ChannelName } from '../core/types.js';
import type { CronScheduler } from '../cron/scheduler.js';
import type { ApprovalQueue } from '../security/approvalQueue.js';
import type { SkillFrontmatter } from '../skills/types.js';
import { agentLlmOptions, applyDefaultLlm, llmOfProfile, loadRuntimeConfig, readRawConfig, saveRuntimeConfig } from '../runtime/config.js';
import { addProfile, deleteProfile, setDefault, updateProfile, viewOf, type ProfileInput } from './llmProfiles.js';
import type { AgentLlmOptions } from './agents.js';
import { type SiblingSupervisor, pingHealth, readLogTail } from './supervisor.js';
import { readCalls } from './orchestration.js';
import { MAX_ATTACHMENT_BYTES, humanSize, messageWithAttachments, safeName, saveAttachment, toInlineImage, type SavedAttachment } from '../channels/attachments.js';
import { createAdapter, modelSupportsVision, resolveConfig } from '../core/llm.js';
import { installFromCatalog, listCatalog } from '../skills/catalog.js';
import { transcribeVoice, voiceMessageText } from '../media/voice.js';
import { speakableText } from '../media/client.js';
import type { LLMImage } from '../core/types.js';
import {
  type DashboardUser, SESSION_COOKIE, LoginLimiter, authenticate, clearSessionCookie, clientIp,
  SetupCodes, createSessionToken, hashPassword, isSameOrigin, isValidEmail, loadSessionKey, normalizeEmail, parseCookies,
  readSessionToken, setSessionCookie, userFingerprint, validatePasswordStrength, verifyPassword,
} from './auth.js';
import { mapSecretFields } from '../security/secretFields.js';
import { validateWithinDir } from '../security/pathGuard.js';
import { isPlaywrightInstalled, playwrightUnsupportedReason } from '../tools/lazyDeps.js';
import { PRIVATE_NODE_MAJOR, envWithPrivateNode, installNodeAndRebuild, nodeMajor, platformSlug, privateNodeVersion } from '../runtime/nodeRuntime.js';
import { getRegisteredFile } from '../tools/builtin/sendFile.js';
import type { McpManager } from '../mcp/manager.js';
import { searchMcpRegistry, resolveRegistryServer } from '../mcp/registry.js';
import { authorizeUrl, discoverOAuth, exchangeCode, newState, oauthServerConfig, pkcePair, registerClient } from '../mcp/oauth.js';
import { testEmailConfig, type EmailConfig } from '../tools/builtin/email.js';
import type { McpServerConfig } from '../mcp/types.js';
import {
  SVARAMIND_SERVER_ID, SVARAMIND_APP_URL,
  registerOAuthClient, generatePkce, generateState, buildAuthorizeUrl, exchangeCodeForTokens,
  buildSvaramindConfig, listSvaramindWorkspaces, setSvaramindWorkspace,
} from '../integrations/svaramind.js';

const KNOWLEDGE_UPLOAD_EXTENSIONS = new Set(['.txt', '.md', '.mdx', '.rst', '.csv', '.log', '.jsonl', '.pdf', '.docx']);

// ── Svaramind OAuth flow state ────────────────────────────────────────────
// The redirect from Svaramind's hosted login page lands on an unauthenticated
// route (a top-level browser navigation can't carry the dashboard's bearer
// token), so the in-flight PKCE verifier/client id have to live somewhere
// keyed by `state` rather than in the (authenticated) request that started
// the flow. In-memory + a short TTL is enough - this is a single-process
// runtime and the flow only needs to survive a few minutes of user login time.

interface PendingSvaramindFlow {
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  createdAt: number;
}
const pendingSvaramindFlows = new Map<string, PendingSvaramindFlow>();
const SVARAMIND_FLOW_TTL_MS = 10 * 60 * 1000;

function cleanupExpiredSvaramindFlows(): void {
  const cutoff = Date.now() - SVARAMIND_FLOW_TTL_MS;
  for (const [state, flow] of pendingSvaramindFlows) {
    if (flow.createdAt < cutoff) pendingSvaramindFlows.delete(state);
  }
}

// Sign-ins for any OAuth MCP server (src/mcp/oauth.ts), kept the same way: by state, for a few minutes
interface PendingAppFlow {
  id: string;
  name: string;
  url: string;
  verifier: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  resource: string;
  redirectUri: string;
  createdAt: number;
}
const pendingAppFlows = new Map<string, PendingAppFlow>();
function cleanupExpiredAppFlows(): void {
  const cutoff = Date.now() - SVARAMIND_FLOW_TTL_MS;
  for (const [state, flow] of pendingAppFlows) if (flow.createdAt < cutoff) pendingAppFlows.delete(state);
}

function appResultPage(opts: { ok: boolean; name: string; message: string }): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(opts.name)}</title>
<meta http-equiv="refresh" content="${opts.ok ? '2' : '0'}; url=/dashboard/#/mcp">
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#0f1115;color:#e6e6e6;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center;}
.card{max-width:360px;padding:24px;}h1{font-size:16px;}p{color:#9aa1ac;font-size:14px;}</style>
</head><body><div class="card"><h1>${opts.ok ? `Connected to ${escapeHtml(opts.name)}` : 'Could not connect'}</h1><p>${escapeHtml(opts.message)}</p></div></body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function svaramindResultPage(opts: { ok: boolean; message: string }): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Svaramind</title>
<meta http-equiv="refresh" content="${opts.ok ? '2' : '0'}; url=/dashboard/#/mcp">
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#0f1115;color:#e6e6e6;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center;}
.card{max-width:360px;padding:24px;}h1{font-size:16px;}p{color:#9aa1ac;font-size:14px;}</style>
</head><body><div class="card"><h1>${opts.ok ? 'Connected to Svaramind' : 'Could not connect'}</h1><p>${escapeHtml(opts.message)}</p></div></body></html>`;
}

export interface DashboardOptions {
  agent: SvaraAgent;
  scheduler?: CronScheduler | null;
  approvalQueue?: ApprovalQueue | null;
  mcpManager?: McpManager | null;
  /** Respawns the runtime process and exits this one - powers the dashboard's "Restart runtime" button. Not available in library mode. */
  restart?: () => void;
  token?: string;
  /** Email + password accounts. Also read live from `dashboard.users` in the config file, so `svara user add` needs no restart. */
  users?: DashboardUser[];
  /** Path to svara.config.json - lets the Settings page read/write it directly. */
  configPath?: string;
  /** Runs sibling agents as child processes of this runtime (created by the standalone runtime for a normal `svara start`). */
  supervisor?: SiblingSupervisor;
  /** Set when THIS process is itself a managed sibling: the only credential accepted is this token (sent by the parent's proxy). */
  embeddedToken?: string;
  /** Plugins listed in the config that could not even be loaded (their file or package is missing). */
  pluginLoadErrors?: Array<{ module: string; error: string }>;
  /** How long after boot the account-creation page stays open when there is no out-of-band proof of ownership (no linked Telegram). @default 60 minutes */
  setupWindowMs?: number;
}

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

export function mountDashboard(app: SvaraApp, opts: DashboardOptions): void {
  const expressApp = app.getExpressApp();
  const supervisor = opts.supervisor;
  // dist/dashboard/serve.js (this file, compiled) -> ../../dashboard/dist (package root/dashboard/dist)
  const dashboardDist = path.resolve(__dirname, '../../dashboard/dist');
  // Where uploaded knowledge documents get written - next to the config file
  // (or cwd if running without one) so they're easy to find and back up.
  const knowledgeDir = path.resolve(opts.configPath ? path.dirname(opts.configPath) : process.cwd(), 'knowledge-uploads');
  // opts.configPath defaults to the relative 'svara.config.json' (see
  // runtime/standalone.ts) - path.dirname() on that yields '.', not an
  // absolute directory, so anything that needs a real parent directory (the
  // Agents page's sibling-folder logic) must resolve it against cwd first,
  // same as knowledgeDir above already (correctly) does via path.resolve().
  const configDir = opts.configPath ? path.resolve(path.dirname(opts.configPath)) : undefined;
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      cb(null, KNOWLEDGE_UPLOAD_EXTENSIONS.has(path.extname(file.originalname).toLowerCase()));
    },
  });

  // ── Reverse proxy to managed sibling agents: /a/<name>/... -> 127.0.0.1:<port>/... ──
  // Gated by the SAME login as this dashboard; the child itself only accepts the
  // per-start token injected here, so its port is useless to anyone else on the box.
  if (supervisor && !opts.embeddedToken) {
    expressApp.use('/a/:name', (req: Request, res: Response) => {
      void (async () => {
        const name = String(req.params.name);
        const auth = await authorize(req);
        if (auth.result !== 'ok') {
          if (req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')) { res.redirect('/dashboard/'); return; }
          res.status(auth.result === 'forbidden' ? 403 : 401).json({ error: auth.result === 'forbidden' ? 'Forbidden' : 'Unauthorized', auth: auth.auth });
          return;
        }
        const state = supervisor.state(name);
        const token = supervisor.tokenFor(name);
        if (!state || !token || (state.status !== 'running' && state.status !== 'starting')) {
          res.status(502).type('text/plain').send(`Agent "${name}" is not running. Start it from the Agents page.`);
          return;
        }
        const headers = { ...req.headers } as http.OutgoingHttpHeaders;
        delete headers.cookie; // never hand this dashboard's session to the child
        delete headers.origin;
        headers.host = `127.0.0.1:${state.port}`;
        headers.authorization = `Bearer ${token}`;
        const replay = parsedBodyReplay(req);
        if (replay) {
          headers['content-length'] = String(replay.length);
          delete headers['transfer-encoding'];
        }
        const upstream = http.request({ host: '127.0.0.1', port: state.port, method: req.method, path: req.url, headers }, (up) => {
          const out = { ...up.headers } as http.OutgoingHttpHeaders;
          // The child redirects within ITS root (e.g. /dashboard -> /dashboard/): keep the browser under /a/<name>.
          if (typeof out.location === 'string' && out.location.startsWith('/')) out.location = `/a/${name}${out.location}`;
          res.writeHead(up.statusCode ?? 502, out);
          up.pipe(res);
        });
        upstream.on('error', () => { if (!res.headersSent) res.status(502).type('text/plain').send(`Agent "${name}" did not respond.`); else res.end(); });
        res.on('close', () => upstream.destroy());
        if (replay) upstream.end(replay);
        else req.pipe(upstream);
      })().catch(() => { if (!res.headersSent) res.status(500).end(); });
    });
  }

  if (fs.existsSync(path.join(dashboardDist, 'index.html'))) {
    expressApp.use('/dashboard', express.static(dashboardDist));
    expressApp.get('/dashboard/*', (_req, res) => res.sendFile(path.join(dashboardDist, 'index.html')));
  } else {
    expressApp.get('/dashboard', (_req, res) => {
      res.status(503).type('text/plain').send(
        'Dashboard not built. Run: npm run build:dashboard (inside the SvaraJS package).'
      );
    });
  }

  // Svaramind's hosted login page redirects the user's browser straight
  // here after sign-in - a top-level navigation, so it can't carry the
  // dashboard's bearer token. Deliberately outside the `api` router below.
  expressApp.get('/svaramind/oauth/callback', asyncRoute(async (req, res) => {
    const { code, state, error: oauthError } = req.query;

    if (oauthError) {
      res.status(400).send(svaramindResultPage({ ok: false, message: String(oauthError) }));
      return;
    }
    const flow = typeof state === 'string' ? pendingSvaramindFlows.get(state) : undefined;
    if (!flow) {
      res.status(400).send(svaramindResultPage({
        ok: false,
        message: 'This sign-in link expired or was already used - go back to the dashboard and try connecting again.',
      }));
      return;
    }
    pendingSvaramindFlows.delete(state as string);

    if (!opts.mcpManager) {
      res.status(400).send(svaramindResultPage({ ok: false, message: 'MCP is not enabled on this runtime.' }));
      return;
    }
    if (typeof code !== 'string') {
      res.status(400).send(svaramindResultPage({ ok: false, message: 'Svaramind did not return an authorization code.' }));
      return;
    }

    try {
      const tokens = await exchangeCodeForTokens({ code, redirectUri: flow.redirectUri, codeVerifier: flow.codeVerifier, clientId: flow.clientId });
      const config = buildSvaramindConfig(tokens, flow.clientId);
      if (opts.mcpManager.isConnected(SVARAMIND_SERVER_ID)) await opts.mcpManager.disconnect(SVARAMIND_SERVER_ID);
      await opts.mcpManager.connect(config);
      if (opts.configPath) {
        const current = await readRawConfig(opts.configPath);
        const servers = Array.isArray(current.mcpServers)
          ? (current.mcpServers as Array<{ id?: string }>).filter((s) => s.id !== SVARAMIND_SERVER_ID)
          : [];
        servers.push(config);
        await saveRuntimeConfig(opts.configPath, { ...current, mcpServers: servers });
      }
      res.send(svaramindResultPage({ ok: true, message: 'Redirecting you back to the dashboard...' }));
    } catch (err) {
      res.status(502).send(svaramindResultPage({ ok: false, message: (err as Error).message }));
    }
  }));

  // Any OAuth MCP app (Notion, Linear, Atlassian, ...): the app's own sign-in page sends the browser back here
  expressApp.get('/mcp/oauth/callback', asyncRoute(async (req, res) => {
    const { code, state, error: oauthError, error_description: oauthDesc } = req.query;
    const flow = typeof state === 'string' ? pendingAppFlows.get(state) : undefined;
    const name = flow?.name ?? 'the app';
    if (oauthError) {
      res.status(400).send(appResultPage({ ok: false, name, message: String(oauthDesc || oauthError) }));
      return;
    }
    if (!flow) {
      res.status(400).send(appResultPage({ ok: false, name, message: 'This sign-in link expired or was already used. Go back and connect again.' }));
      return;
    }
    pendingAppFlows.delete(state as string);
    if (!opts.mcpManager || typeof code !== 'string') {
      res.status(400).send(appResultPage({ ok: false, name, message: 'The app did not return an authorization code.' }));
      return;
    }
    try {
      const tokens = await exchangeCode({ tokenEndpoint: flow.tokenEndpoint, resource: flow.resource }, {
        code, redirectUri: flow.redirectUri, verifier: flow.verifier, clientId: flow.clientId, clientSecret: flow.clientSecret,
      });
      const config = oauthServerConfig({ id: flow.id, name: flow.name, url: flow.url, tokens, clientId: flow.clientId, clientSecret: flow.clientSecret, tokenUrl: flow.tokenEndpoint, resource: flow.resource });
      if (opts.mcpManager.isConnected(flow.id)) await opts.mcpManager.disconnect(flow.id);
      await opts.mcpManager.connect(config);
      if (opts.configPath) {
        const current = await readRawConfig(opts.configPath);
        const servers = Array.isArray(current.mcpServers) ? (current.mcpServers as Array<{ id?: string }>).filter((s) => s.id !== flow.id) : [];
        servers.push(config);
        await saveRuntimeConfig(opts.configPath, { ...current, mcpServers: servers });
      }
      res.send(appResultPage({ ok: true, name: flow.name, message: 'You can close this window.' }));
    } catch (err) {
      res.status(502).send(appResultPage({ ok: false, name: flow.name, message: (err as Error).message }));
    }
  }));

  // A file the agent attached via send_file (docx/xlsx/pptx skills, etc.) -
  // deliberately outside the bearer-protected `api` router below, the same
  // way the Svaramind callback is: a plain `<a href>` download link in the
  // chat can't carry an Authorization header. The random UUID token is the
  // security boundary here (unguessable capability URL), not the dashboard
  // bearer token.
  expressApp.get('/api/files/:token', (req, res) => {
    const file = getRegisteredFile(req.params.token);
    if (!file) {
      res.status(404).json({ error: 'File not found or expired.' });
      return;
    }
    res.setHeader('Content-Type', file.mimeType ?? 'application/octet-stream');
    res.setHeader('Content-Length', String(file.size));
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.filename)}"`);
    res.sendFile(file.absolutePath, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'File not found or expired.' });
    });
  });

  const api = express.Router();

  // ── Auth: email+password sessions (preferred) or the legacy bearer token ──
  const sessionKey = loadSessionKey(configDir);
  const limiter = new LoginLimiter();
  const setupCodes = new SetupCodes();
  const bootAt = Date.now();
  const setupWindowMs = opts.setupWindowMs ?? 60 * 60 * 1000;
  let setupBusy = false; // serialises first-account creation so two racing visitors cannot both win
  // Counts every code request (not just failures): 3 per 15 min per client, 6 per hour overall.
  const setupRequestLimiter = new LoginLimiter([
    { prefix: 'ip', max: 3, windowMs: 15 * 60 * 1000 },
    { prefix: 'email', max: 6, windowMs: 60 * 60 * 1000 },
  ]);
  let usersCache: { at: number; users: DashboardUser[] } | null = null;

  async function getUsers(fresh = false): Promise<DashboardUser[]> {
    if (!fresh && usersCache && Date.now() - usersCache.at < 3000) return usersCache.users;
    let users = opts.users ?? [];
    if (opts.configPath) {
      try {
        const raw = await readRawConfig(opts.configPath);
        const d = raw.dashboard;
        if (isPlainObject(d) && Array.isArray(d.users)) {
          users = d.users.filter((u): u is DashboardUser =>
            isPlainObject(u) && typeof u.email === 'string' && typeof u.passwordHash === 'string');
        }
      } catch {
        // unreadable config: keep whatever we had
      }
    }
    usersCache = { at: Date.now(), users };
    return users;
  }

  function bearerMatches(req: Request): boolean {
    if (!opts.token) return false;
    const h = req.headers.authorization;
    if (!h || !h.startsWith('Bearer ')) return false;
    const a = Buffer.from(h.slice(7));
    const b = Buffer.from(opts.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** The logged-in user for this request's session cookie, or null. */
  async function sessionUser(req: Request): Promise<DashboardUser | null> {
    const session = readSessionToken(sessionKey, parseCookies(req.headers.cookie)[SESSION_COOKIE]);
    if (!session) return null;
    const users = await getUsers();
    const user = users.find((u) => normalizeEmail(u.email) === session.email);
    return user && userFingerprint(user) === session.fingerprint ? user : null;
  }

  const authRouter = express.Router();

  authRouter.get('/config', asyncRoute(async (_req, res) => {
    if (opts.embeddedToken) { res.json({ mode: 'none', canSetup: false, setupMethod: null, setupMinutesLeft: null, setupViaLog: false, embedded: true }); return; }
    const users = await getUsers();
    const setup = users.length ? null : await setupState();
    res.json({
      mode: users.length ? 'password' : opts.token ? 'token' : 'none',
      canSetup: users.length === 0,
      setupMethod: setup?.method ?? null,
      setupMinutesLeft: setup?.minutesLeft ?? null,
      setupViaLog: setup?.viaLog ?? false,
    });
  }));

  /**
   * How the first account may be created:
   *  - 'direct' nothing to verify against yet: anyone may register, but only during the setup window after boot
   *  - 'code'   a one-time code proves control of the server: sent to the linked Telegram owner, or - when none is
   *             linked and the window has passed - written to the server log (`viaLog`). Never a dead end.
   */
  async function setupState(): Promise<{ method: 'code' | 'direct'; minutesLeft: number; viaLog: boolean }> {
    let hasOwnerChannel = false;
    try {
      const raw = opts.configPath ? await readRawConfig(opts.configPath) : {};
      const channels = isPlainObject(raw.channels) ? raw.channels : {};
      const tg = isPlainObject(channels.telegram) ? channels.telegram : {};
      hasOwnerChannel = !!opts.agent.getChannel('telegram') && Array.isArray(tg.allowedUserIds) && tg.allowedUserIds.length > 0;
    } catch { /* treat as no owner channel */ }
    if (hasOwnerChannel) return { method: 'code', minutesLeft: 0, viaLog: false };
    const left = bootAt + setupWindowMs - Date.now();
    return left > 0
      ? { method: 'direct', minutesLeft: Math.ceil(left / 60000), viaLog: false }
      : { method: 'code', minutesLeft: 0, viaLog: true };
  }

  void (async () => {
    if (opts.embeddedToken || (await getUsers(true)).length) return;
    const s = await setupState();
    if (s.method === 'direct') console.log(`[@yesvara/svara] No dashboard account yet. Open /dashboard in your browser to create one (open for ${s.minutesLeft} minutes).`);
  })();

  /** Writes the user list back into svara.config.json (keeping the rest of the `dashboard` block, e.g. the legacy token). */
  async function persistUsers(users: DashboardUser[]): Promise<void> {
    if (!opts.configPath) throw new Error('No config file available on this runtime.');
    const raw = await readRawConfig(opts.configPath);
    const dash = isPlainObject(raw.dashboard) ? raw.dashboard : {};
    await saveRuntimeConfig(opts.configPath, { ...raw, dashboard: { ...dash, users } });
    usersCache = null;
  }

  // ── First-run setup: create the first account from the browser, no SSH ──
  // Only open while NO account exists. Ownership is proven with a one-time code
  // sent to the owner's Telegram (allowed users) and printed to the server log.
  authRouter.post('/setup/request', asyncRoute(async (req, res) => {
    if ((await getUsers(true)).length) { res.status(409).json({ error: 'An account already exists.' }); return; }
    if (!isSameOrigin(req)) { res.status(403).json({ error: 'Forbidden' }); return; }
    if ((await setupState()).method !== 'code') { res.status(400).json({ error: 'A setup code is not needed here.' }); return; }
    const ip = clientIp(req);
    const wait = setupRequestLimiter.retryAfter(ip, 'setup');
    if (wait > 0) {
      res.setHeader('Retry-After', String(wait));
      res.status(429).json({ error: `Too many code requests. Try again in ${Math.ceil(wait / 60)} minute(s).` });
      return;
    }
    setupRequestLimiter.fail(ip, 'setup');

    const code = setupCodes.issue();
    const message = `Your ${opts.agent.name} dashboard setup code: ${code}\n\nValid for 10 minutes. If you did not ask for this, ignore it.`;
    console.log(`[@yesvara/svara] Dashboard setup code: ${code} (valid 10 minutes)`);

    const delivered: string[] = ['server log'];
    try {
      const tg = opts.agent.getChannel('telegram');
      const raw = opts.configPath ? await readRawConfig(opts.configPath) : {};
      const channels = isPlainObject(raw.channels) ? raw.channels : {};
      const tgCfg = isPlainObject(channels.telegram) ? channels.telegram : {};
      const ids = Array.isArray(tgCfg.allowedUserIds) ? tgCfg.allowedUserIds : [];
      if (tg && ids.length) {
        let ok = 0;
        for (const id of ids) {
          try { await tg.send(String(id), message); ok += 1; } catch { /* user never opened the bot */ }
        }
        if (ok) delivered.unshift('telegram');
      }
    } catch {
      // Telegram is best-effort; the server log copy above always exists.
    }
    res.json({ ok: true, delivered });
  }));

  authRouter.post('/setup/complete', express.json({ limit: '10kb' }), asyncRoute(async (req, res) => {
    if ((await getUsers(true)).length) { res.status(409).json({ error: 'An account already exists.' }); return; }
    if (!isSameOrigin(req)) { res.status(403).json({ error: 'Forbidden' }); return; }
    if (!opts.configPath) { res.status(400).json({ error: 'No config file available on this runtime.' }); return; }

    const email = typeof req.body?.email === 'string' ? normalizeEmail(req.body.email) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    if (!isValidEmail(email)) { res.status(400).json({ error: 'Enter a valid email address.' }); return; }
    const weak = validatePasswordStrength(password);
    if (weak) { res.status(400).json({ error: weak }); return; }
    const method = (await setupState()).method;
    if (method === 'code' && !setupCodes.consume(code)) {
      res.status(400).json({ error: 'That code is wrong or expired. Request a new one.' });
      return;
    }

    if (setupBusy) { res.status(409).json({ error: 'An account already exists.' }); return; }
    setupBusy = true;
    try {
      if ((await getUsers(true)).length) { res.status(409).json({ error: 'An account already exists.' }); return; }
      const user: DashboardUser = { email, passwordHash: hashPassword(password) };
      await persistUsers([user]);
      setSessionCookie(req, res, createSessionToken(sessionKey, user));
      res.json({ ok: true, email });
    } finally {
      setupBusy = false;
    }
  }));

  // ── Account management (signed-in users) ──
  async function requireSession(req: Request, res: Response): Promise<DashboardUser | null> {
    const user = await sessionUser(req);
    if (!user) { res.status(401).json({ error: 'Unauthorized', auth: 'password' }); return null; }
    if (!['GET', 'HEAD'].includes(req.method) && !isSameOrigin(req)) { res.status(403).json({ error: 'Forbidden' }); return null; }
    return user;
  }

  authRouter.get('/users', asyncRoute(async (req, res) => {
    if (!(await requireSession(req, res))) return;
    res.json({ users: (await getUsers(true)).map((u) => ({ email: u.email })) });
  }));

  authRouter.post('/users', express.json({ limit: '10kb' }), asyncRoute(async (req, res) => {
    if (!(await requireSession(req, res))) return;
    const email = typeof req.body?.email === 'string' ? normalizeEmail(req.body.email) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!isValidEmail(email)) { res.status(400).json({ error: 'Enter a valid email address.' }); return; }
    const weak = validatePasswordStrength(password);
    if (weak) { res.status(400).json({ error: weak }); return; }
    const users = await getUsers(true);
    if (users.some((u) => normalizeEmail(u.email) === email)) { res.status(409).json({ error: 'That email already has an account.' }); return; }
    await persistUsers([...users, { email, passwordHash: hashPassword(password) }]);
    res.json({ ok: true });
  }));

  authRouter.delete('/users/:email', asyncRoute(async (req, res) => {
    const me = await requireSession(req, res);
    if (!me) return;
    const email = normalizeEmail(req.params.email);
    if (email === normalizeEmail(me.email)) { res.status(400).json({ error: 'You cannot remove your own account.' }); return; }
    const users = await getUsers(true);
    if (!users.some((u) => normalizeEmail(u.email) === email)) { res.status(404).json({ error: 'No such user.' }); return; }
    await persistUsers(users.filter((u) => normalizeEmail(u.email) !== email));
    res.json({ ok: true });
  }));

  authRouter.get('/me', asyncRoute(async (req, res) => {
    const user = await sessionUser(req);
    res.json({ authenticated: !!user, email: user?.email ?? null });
  }));

  authRouter.post('/login', express.json({ limit: '10kb' }), asyncRoute(async (req, res) => {
    const users = await getUsers(true);
    if (!users.length) { res.status(400).json({ error: 'Password login is not enabled.' }); return; }
    if (!isSameOrigin(req)) { res.status(403).json({ error: 'Forbidden' }); return; }

    const email = typeof req.body?.email === 'string' ? normalizeEmail(req.body.email) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const ip = clientIp(req);
    const wait = limiter.retryAfter(ip, email);
    if (wait > 0) {
      res.setHeader('Retry-After', String(wait));
      res.status(429).json({ error: `Too many attempts. Try again in ${Math.ceil(wait / 60)} minute(s).` });
      return;
    }
    const user = email && password ? authenticate(users, email, password) : null;
    if (!user) {
      limiter.fail(ip, email);
      res.status(401).json({ error: 'Incorrect email or password.' });
      return;
    }
    limiter.success(ip, email);
    setSessionCookie(req, res, createSessionToken(sessionKey, user));
    res.json({ ok: true, email: user.email });
  }));

  authRouter.post('/logout', (req, res) => {
    if (!isSameOrigin(req)) { res.status(403).json({ error: 'Forbidden' }); return; }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  authRouter.post('/password', express.json({ limit: '10kb' }), asyncRoute(async (req, res) => {
    const user = await sessionUser(req);
    if (!user) { res.status(401).json({ error: 'Unauthorized', auth: 'password' }); return; }
    if (!isSameOrigin(req)) { res.status(403).json({ error: 'Forbidden' }); return; }
    if (!opts.configPath) { res.status(400).json({ error: 'No config file available on this runtime.' }); return; }

    const current = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const next = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const ip = clientIp(req);
    const wait = limiter.retryAfter(ip, normalizeEmail(user.email));
    if (wait > 0) { res.status(429).json({ error: 'Too many attempts. Try again later.' }); return; }
    if (!verifyPassword(current, user.passwordHash)) {
      limiter.fail(ip, normalizeEmail(user.email));
      res.status(400).json({ error: 'Current password is incorrect.' });
      return;
    }
    const weak = validatePasswordStrength(next);
    if (weak) { res.status(400).json({ error: weak }); return; }

    const raw = await readRawConfig(opts.configPath);
    const dash = isPlainObject(raw.dashboard) ? raw.dashboard : {};
    const list = Array.isArray(dash.users) ? (dash.users as DashboardUser[]) : [];
    const updated = list.map((u) => (normalizeEmail(u.email) === normalizeEmail(user.email) ? { ...u, passwordHash: hashPassword(next) } : u));
    await saveRuntimeConfig(opts.configPath, { ...raw, dashboard: { ...dash, users: updated } });
    usersCache = null;
    // The old password's fingerprint is now invalid - issue a fresh session for this browser.
    const fresh = (await getUsers(true)).find((u) => normalizeEmail(u.email) === normalizeEmail(user.email));
    if (fresh) setSessionCookie(req, res, createSessionToken(sessionKey, fresh));
    res.json({ ok: true });
  }));

  /**
   * Whether this request may use the dashboard API (or the sibling proxy):
   * 'ok', 'forbidden' (cross-origin write with a cookie session) or 'unauthorized'.
   */
  async function authorize(req: Request): Promise<{ result: 'ok' | 'forbidden' | 'unauthorized'; auth: 'password' | 'token' | 'embedded' }> {
    if (opts.embeddedToken) {
      const h = req.headers.authorization;
      const a = Buffer.from(h && h.startsWith('Bearer ') ? h.slice(7) : '');
      const b = Buffer.from(opts.embeddedToken);
      return { result: a.length === b.length && crypto.timingSafeEqual(a, b) ? 'ok' : 'unauthorized', auth: 'embedded' };
    }
    const users = await getUsers();
    if (!users.length && !opts.token) return { result: 'ok', auth: 'token' };
    if (bearerMatches(req)) return { result: 'ok', auth: users.length ? 'password' : 'token' };
    if (users.length) {
      if (await sessionUser(req)) {
        if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isSameOrigin(req)) return { result: 'forbidden', auth: 'password' };
        return { result: 'ok', auth: 'password' };
      }
      return { result: 'unauthorized', auth: 'password' };
    }
    return { result: 'unauthorized', auth: 'token' };
  }

  api.use((req: Request, res: Response, next: NextFunction) => {
    authorize(req).then((a) => {
      if (a.result === 'ok') { next(); return; }
      if (a.result === 'forbidden') { res.status(403).json({ error: 'Forbidden' }); return; }
      res.status(401).json({ error: 'Unauthorized', auth: a.auth });
    }).catch(next);
  });

  api.get('/status', (_req, res) => {
    res.json({
      name: opts.agent.name,
      uptimeSeconds: Math.floor(process.uptime()),
      channels: opts.agent.getChannelNames(),
    });
  });

  api.get('/config', asyncRoute(async (_req, res) => {
    if (!opts.configPath) { res.json({}); return; }
    const raw = await readRawConfig(opts.configPath);
    res.json(stripDashboardAuth(redactSecrets(raw)));
  }));

  // ── Chat (dashboard's own chat page - kept behind the same bearer auth as
  // the rest of /api/*, unlike the top-level POST /chat the runtime mounts
  // for external API consumers) ─────────────────────────────────────────

  // ── Chat input: text, plus optional files/images (multipart) ──────────────────────────────
  // JSON ({ message, sessionId }) still works; the Chat page sends multipart when something is attached. Files are
  // saved under uploads/web/<session>/ and described to the agent (it can open them with its tools); images are also
  // shown to the model directly when it can read them.
  const MAX_CHAT_FILES = 5;
  const MAX_CHAT_TOTAL_BYTES = 24 * 1024 * 1024; // stays under a typical reverse-proxy body limit (nginx: 25m)
  const chatUploader = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_ATTACHMENT_BYTES, files: MAX_CHAT_FILES } }).array('files', MAX_CHAT_FILES);
  const chatUpload = (req: Request, res: Response, next: NextFunction): void => {
    chatUploader(req, res, (err?: unknown) => {
      if (!err) { next(); return; }
      const code = (err as { code?: string }).code;
      const error = code === 'LIMIT_FILE_SIZE' ? 'A file is larger than 20 MB.'
        : code === 'LIMIT_FILE_COUNT' || code === 'LIMIT_UNEXPECTED_FILE' ? `You can attach up to ${MAX_CHAT_FILES} files.`
        : (err as Error).message;
      res.status(400).json({ error });
    });
  };

  async function collectChatInput(req: Request, sessionId: string): Promise<{ message: string; images?: LLMImage[]; error?: string; text?: string; files?: SavedAttachment[] }> {
    const files = ((req as Request & { files?: Express.Multer.File[] }).files ?? []);
    const text = typeof req.body?.message === 'string' ? req.body.message : '';
    if (!text.trim() && !files.length) return { message: '', error: 'message is required.' };
    if (!files.length) return { message: text, text, files: [] };
    const total = files.reduce((n, f) => n + f.size, 0);
    if (total > MAX_CHAT_TOTAL_BYTES) return { message: '', error: `The attachments add up to more than ${Math.round(MAX_CHAT_TOTAL_BYTES / 1024 / 1024)} MB. Send fewer or smaller files.` };

    const dir = path.join(configDir ?? process.cwd(), 'uploads', 'web', safeName(sessionId));
    const saved: SavedAttachment[] = [];
    const images: LLMImage[] = [];
    const spoken: string[] = [];
    for (const f of files) {
      // multer decodes the filename as latin1; browsers send UTF-8.
      const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
      const mimeType = f.mimetype || 'application/octet-stream';
      const att = await saveAttachment({ dir, name, mimeType, buffer: f.buffer });
      // A recording made with the chat's microphone button becomes words; other audio stays a file for the tools
      if (mimeType.startsWith('audio/') && /^voice[-_.]/i.test(name)) {
        const heard = await transcribeVoice(opts.agent.media, opts.agent.voice, f.buffer, { mimeType, filename: name });
        if (heard.ok) { spoken.push(heard.text); continue; }
      }
      saved.push(att);
      const inline = toInlineImage(att, f.buffer);
      if (inline) images.push(inline);
    }
    const said = spoken.length ? voiceMessageText(spoken.join('\n'), text) : text;
    return { message: messageWithAttachments(said, saved), images: images.length ? images : undefined, text: said, files: saved };
  }

  // ── Turns in progress ──────────────────────────────────────────────────────────────────
  // The agent saves a conversation turn only when it FINISHES, so while it works neither the question nor the
  // (possibly long) reply exists in the database. Remember running turns here so the page can show them again after
  // the user navigates away, reloads, or opens another tab.
  interface RunningTurn { message: string; files: Array<{ name: string; mimeType: string; sizeLabel: string }>; startedAt: number; tools: string[] }
  const running = new Map<string, RunningTurn>();

  function beginTurn(sessionId: string, input: { text?: string; files?: SavedAttachment[] }): () => void {
    const turn: RunningTurn = {
      message: input.text ?? '',
      files: (input.files ?? []).map((f) => ({ name: f.name, mimeType: f.mimeType, sizeLabel: humanSize(f.size) })),
      startedAt: Date.now(),
      tools: [],
    };
    running.set(sessionId, turn);
    const onTool = (evt: { sessionId: string; tools: string[] }) => { if (evt.sessionId === sessionId) turn.tools.push(...evt.tools); };
    opts.agent.on('tool:call', onTool);
    return () => {
      opts.agent.off('tool:call', onTool);
      if (running.get(sessionId) === turn) running.delete(sessionId);
    };
  }

  // ── Saved chat models (Settings > AI Provider) ────────────────────────────────────────────
  // Several connections side by side, one default. Switching the default (or editing the active one) is applied to the
  // running agent right away; keys are encrypted at rest and never returned.
  async function applyDefaultToAgent(): Promise<{ applied: boolean; warning?: string }> {
    if (!opts.configPath) return { applied: false };
    try {
      const eff = await loadRuntimeConfig(opts.configPath);
      const o = agentLlmOptions(eff.llm) ?? {};
      opts.agent.useModel(eff.model, o);
      return { applied: true };
    } catch (err) {
      return { applied: false, warning: `Saved, but the running agent could not switch: ${(err as Error).message}. Restart the runtime to apply it.` };
    }
  }

  async function mutateProfiles(
    res: Response,
    fn: (raw: Record<string, unknown>) => { raw: Record<string, unknown>; id?: string } | { error: string },
    touchesActive: (raw: Record<string, unknown>, next: Record<string, unknown>) => boolean,
  ): Promise<void> {
    if (!opts.configPath) { res.status(400).json({ error: 'No config file available on this runtime.' }); return; }
    const current = await readRawConfig(opts.configPath);
    const out = fn(current);
    if ('error' in out) { res.status(400).json({ error: out.error }); return; }
    await saveRuntimeConfig(opts.configPath, out.raw);
    const saved = await readRawConfig(opts.configPath);
    const applied = touchesActive(current, saved) ? await applyDefaultToAgent() : { applied: false };
    res.json({ ...viewOf(saved), ...applied, id: out.id, activeModel: opts.agent.model });
  }

  api.get('/llm', asyncRoute(async (_req, res) => {
    const raw = opts.configPath ? await readRawConfig(opts.configPath) : {};
    res.json({ ...viewOf(raw), activeModel: opts.agent.model, canSwitch: !!opts.configPath });
  }));

  api.post('/llm/profiles', express.json(), asyncRoute(async (req, res) => {
    await mutateProfiles(res, (raw) => addProfile(raw, (req.body ?? {}) as ProfileInput), () => false);
  }));

  api.put('/llm/profiles/:id', express.json(), asyncRoute(async (req, res) => {
    // Editing the model that is currently the default changes what the agent runs on, so re-apply it.
    await mutateProfiles(res, (raw) => updateProfile(raw, req.params.id, (req.body ?? {}) as ProfileInput),
      (_before, after) => after.defaultLlm === req.params.id);
  }));

  api.delete('/llm/profiles/:id', asyncRoute(async (req, res) => {
    await mutateProfiles(res, (raw) => deleteProfile(raw, req.params.id), () => false);
  }));

  api.post('/llm/default', express.json(), asyncRoute(async (req, res) => {
    const id = typeof req.body?.id === 'string' ? req.body.id : '';
    await mutateProfiles(res, (raw) => setDefault(raw, id), () => true);
  }));

  // Sends one tiny request through a saved model so a wrong key / base URL / model name shows up now, not mid-chat.
  api.post('/llm/profiles/:id/test', asyncRoute(async (req, res) => {
    if (!opts.configPath) { res.status(400).json({ error: 'No config file available on this runtime.' }); return; }
    const eff = await loadRuntimeConfig(opts.configPath);
    const profile = eff.llmProfiles?.find((p) => p.id === req.params.id)
      ?? (!eff.llmProfiles?.length && req.params.id === 'default' ? { id: 'default', name: 'Default', model: eff.model, ...(eff.llm ?? {}) } : undefined);
    if (!profile) { res.status(404).json({ error: 'No such model.' }); return; }
    const conn = agentLlmOptions(llmOfProfile(profile as Parameters<typeof llmOfProfile>[0])) ?? {};
    const started = Date.now();
    try {
      const adapter = createAdapter(resolveConfig(profile.model, { ...conn, timeout: 25_000 }));
      const reply = await Promise.race([
        adapter.chat([{ role: 'user', content: 'Reply with the single word OK.' }], undefined, 0),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('No answer within 25 seconds.')), 25_000)),
      ]);
      res.json({ ok: true, ms: Date.now() - started, reply: reply.content.slice(0, 80) });
    } catch (err) {
      const key = conn.apiKey;
      const message = (err as Error).message || 'The request failed.';
      res.json({ ok: false, ms: Date.now() - started, error: key ? message.split(key).join('[key]').slice(0, 300) : message.slice(0, 300) });
    }
  }));

  // ── Voice: the chat's microphone and "listen" buttons ─────────────────────────────────
  api.get('/voice', (_req, res) => {
    const media = opts.agent.media;
    res.json({ available: media.configured, transcribe: opts.agent.voice.transcribe, reply: opts.agent.voice.reply, voice: opts.agent.voice.voice ?? null, video: media.videoEnabled });
  });

  api.post('/voice/transcribe', chatUpload, asyncRoute(async (req, res) => {
    const file = ((req as Request & { files?: Express.Multer.File[] }).files ?? [])[0];
    if (!file) { res.status(400).json({ error: 'Send the recording as "files".' }); return; }
    const heard = await transcribeVoice(opts.agent.media, { ...opts.agent.voice, transcribe: true }, file.buffer, { mimeType: file.mimetype || 'audio/webm', filename: file.originalname || 'voice.webm' });
    if (!heard.ok) { res.status(heard.reason === 'no-endpoint' ? 400 : 502).json({ error: heard.reason === 'no-endpoint' ? 'No speech service is set up for this agent.' : heard.reason }); return; }
    res.json({ text: heard.text });
  }));

  api.post('/voice/speak', express.json(), asyncRoute(async (req, res) => {
    const text = speakableText(String(req.body?.text ?? ''), 4000);
    if (!text) { res.status(400).json({ error: 'text is required.' }); return; }
    try {
      const out = await opts.agent.media.speak(text, { voice: typeof req.body?.voice === 'string' ? req.body.voice : opts.agent.voice.voice, format: 'mp3' });
      res.setHeader('Content-Type', out.mimeType);
      res.setHeader('Cache-Control', 'no-store');
      res.send(out.audio);
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  }));

  api.get('/chat/capabilities', asyncRoute(async (_req, res) => {
    const raw = opts.configPath ? await readRawConfig(opts.configPath).catch(() => ({})) : {};
    // The default saved model (if any) decides, like it does for the running agent.
    const effective = applyDefaultLlm(raw as Parameters<typeof applyDefaultLlm>[0]) as { llm?: Record<string, unknown> };
    const llm = effective.llm ?? {};
    res.json({
      vision: modelSupportsVision(opts.agent.model, typeof llm.vision === 'boolean' ? llm.vision : undefined),
      maxFiles: MAX_CHAT_FILES,
      maxFileMB: Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024),
      maxTotalMB: Math.round(MAX_CHAT_TOTAL_BYTES / 1024 / 1024),
    });
  }));

  api.post('/chat', chatUpload, express.json(), asyncRoute(async (req, res) => {
    const reqSessionId = req.body?.sessionId;
    const sessionId = typeof reqSessionId === 'string' && reqSessionId ? reqSessionId : crypto.randomUUID();
    try {
      const input = await collectChatInput(req, sessionId);
      if (input.error) { res.status(400).json({ error: input.error }); return; }
      const endTurn = beginTurn(sessionId, input);
      let result;
      try {
        result = await opts.agent.process(input.message, { sessionId, userId: 'dashboard', images: input.images, metadata: { channel: 'web', target: sessionId } });
      } finally {
        endTurn();
      }
      res.json({
        response: result.response,
        sessionId: result.sessionId,
        toolsUsed: result.toolsUsed,
        retrievedDocuments: result.retrievedDocuments ?? [],
        attachments: result.attachments ?? [],
        iterations: result.iterations,
        usage: result.usage,
        duration: result.duration,
        stopped: result.stopped,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  }));

  // Same as POST /chat above, but streams each tool call as it happens
  // instead of only returning once the whole agentic loop is done - the
  // dashboard's Chat page uses this so "Process steps" fills in live rather
  // than appearing all at once after a 20-30s wait. NDJSON (one JSON object
  // per line) rather than text/event-stream, since EventSource can't send
  // a POST body - a plain chunked response is simpler for a fetch() reader.
  api.post('/chat/stream', chatUpload, express.json(), asyncRoute(async (req, res) => {
    const reqSessionId = req.body?.sessionId;

    // Resolved here (not left to agent.process()'s own default) so it's
    // known upfront to filter this request's own tool:call events out of
    // every other concurrent session sharing this same agent instance.
    const sessionId = typeof reqSessionId === 'string' && reqSessionId ? reqSessionId : crypto.randomUUID();

    let input: { message: string; images?: LLMImage[]; error?: string; text?: string; files?: SavedAttachment[] };
    try {
      input = await collectChatInput(req, sessionId);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    if (input.error) { res.status(400).json({ error: input.error }); return; }

    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no'); // disable nginx response buffering, if proxied
    res.flushHeaders();

    const onToolCall = (evt: { sessionId: string; tools: string[] }) => {
      if (evt.sessionId !== sessionId) return;
      res.write(`${JSON.stringify({ type: 'tool_call', tools: evt.tools })}\n`);
    };
    opts.agent.on('tool:call', onToolCall);
    // Every step as it starts and ends (context lookups, model calls, tool calls), for a live view of the work
    const onStep = (evt: { sessionId: string; phase: string; step: unknown }) => {
      if (evt.sessionId !== sessionId) return;
      res.write(`${JSON.stringify({ type: 'step', phase: evt.phase, step: evt.step })}\n`);
    };
    opts.agent.on('trace:step', onStep);
    const endTurn = beginTurn(sessionId, input);

    try {
      const result = await opts.agent.process(input.message, { sessionId, userId: 'dashboard', images: input.images, metadata: { channel: 'web', target: sessionId } });
      res.write(`${JSON.stringify({
        type: 'done',
        response: result.response,
        sessionId: result.sessionId,
        toolsUsed: result.toolsUsed,
        retrievedDocuments: result.retrievedDocuments ?? [],
        attachments: result.attachments ?? [],
        iterations: result.iterations,
        usage: result.usage,
        duration: result.duration,
        stopped: result.stopped,
        trace: result.trace,
      })}\n`);
    } catch (err) {
      res.write(`${JSON.stringify({ type: 'error', error: (err as Error).message })}\n`);
    } finally {
      endTurn();
      opts.agent.off('tool:call', onToolCall);
      opts.agent.off('trace:step', onStep);
      res.end();
    }
  }));

  api.get('/chat/sessions', (_req, res) => {
    const saved = opts.agent.listSessions(50).map((s) => ({ ...s, pending: running.has(s.sessionId) }));
    // A brand-new chat whose first reply is still being written is not in the database yet - list it anyway.
    const fresh = [...running.entries()]
      .filter(([id]) => !saved.some((s) => s.sessionId === id))
      .map(([id, t]) => ({ sessionId: id, preview: t.message || '(attachment)', messageCount: 1, lastMessageAt: Math.floor(t.startedAt / 1000), pending: true }));
    res.json({ sessions: [...fresh, ...saved] });
  });

  api.get('/chat/sessions/:id/messages', (req, res) => {
    const turn = running.get(req.params.id);
    res.json({
      messages: opts.agent.getSessionMessages(req.params.id),
      // The turn still being worked on, if any: the user's message and the tools used so far.
      pending: turn ? { message: turn.message, files: turn.files, startedAt: turn.startedAt, tools: [...turn.tools] } : null,
    });
  });

  api.delete('/chat/sessions/:id', asyncRoute(async (req, res) => {
    await opts.agent.clearHistory(req.params.id);
    res.json({ deleted: req.params.id });
  }));

  api.put('/config', express.json(), asyncRoute(async (req, res) => {
    if (!opts.configPath) { res.status(400).json({ error: 'No config file available on this runtime.' }); return; }
    try {
      const current = await readRawConfig(opts.configPath);
      const merged = mergeConfigUpdates(current, req.body ?? {});
      // Login accounts are managed only through `svara user` and the Account page. The API settings form
      // may change the shared token, but a save from it must never drop (or expose) the accounts.
      const curDash = isPlainObject(current.dashboard) ? current.dashboard : {};
      if (curDash.users) {
        const incoming = isPlainObject(merged.dashboard) ? merged.dashboard : {};
        merged.dashboard = { ...incoming, users: curDash.users };
      }
      if (isPlainObject(merged.dashboard) && merged.dashboard.token === '[set]') {
        merged.dashboard = { ...merged.dashboard, token: curDash.token };
      }
      await saveRuntimeConfig(opts.configPath, merged);
      // Voice settings apply at once (they are read on every voice message); new tools still need a restart
      if (req.body?.voice || req.body?.media) {
        const live = await loadRuntimeConfig(opts.configPath).catch(() => null);
        if (live) opts.agent.setMediaSettings(live.media ?? {}, live.voice ?? {});
      }
      res.json({ saved: true, restartRequired: true, config: stripDashboardAuth(redactSecrets(merged)) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  api.post('/restart', (_req, res) => {
    if (!opts.restart) { res.status(400).json({ error: 'Restart is not available on this runtime.' }); return; }
    res.json({ restarting: true });
    // Only trigger the actual respawn-and-exit once this response has been
    // flushed to the client - restart() closes the very server sending it.
    res.once('finish', () => opts.restart!());
  });

  // ── Sibling agents (Agents page) ───────────────────────────────────────
  // Only meaningful for a real `svara start` invocation - there's no
  // "sibling folder" concept without a config file's directory to anchor to.

  let agentCreateInProgress = false;
  const AGENT_NAME = /^[a-z][a-z0-9-]{0,50}$/;

  // A managed sibling does not manage others - agents are created and supervised from the main dashboard.
  const noNesting = (_req: Request, res: Response, next: NextFunction) => {
    if (opts.embeddedToken) { res.status(400).json({ error: 'Manage agents from the main dashboard.' }); return; }
    next();
  };

  type SiblingView = {
    name: string; dir: string; port: number | null; managed: boolean;
    status: 'running' | 'starting' | 'stopped' | 'crashed' | 'external';
    restarts: number; lastExit: string | null; url: string | null;
    /** The main agent may call it with ask_agent. */
    orchestration: boolean;
  };

  async function siblingViews(): Promise<SiblingView[]> {
    if (!configDir) return [];
    const { readSiblingConfigs } = await import('./agents.js');
    return Promise.all((await readSiblingConfigs(configDir)).map(async (c) => {
      const st = supervisor?.state(c.name) ?? null;
      let status: SiblingView['status'] = st && st.status !== 'stopped' ? st.status : 'stopped';
      // Running, but not under this supervisor (e.g. the user started it with pm2 on its own port).
      if (status === 'stopped' && c.port !== null && (await pingHealth(c.port))) status = 'external';
      const proxied = status === 'running' || status === 'starting';
      return {
        name: c.name, dir: c.dir, port: c.port, managed: c.managed, status,
        restarts: st?.restarts ?? 0, lastExit: st?.lastExit ?? null,
        url: proxied ? `/a/${c.name}/dashboard/` : null,
        orchestration: supervisor ? supervisor.isOrchestrationAllowed(c.name) : false,
      };
    }));
  }

  async function findSibling(name: string) {
    if (!configDir || !AGENT_NAME.test(name)) return null;
    const { readSiblingConfigs } = await import('./agents.js');
    return (await readSiblingConfigs(configDir)).find((c) => c.name === name) ?? null;
  }

  api.get('/agents', noNesting, asyncRoute(async (_req, res) => {
    res.json({ agents: await siblingViews(), canRun: !!supervisor });
  }));

  // Recent calls the main agent made to its team (ask_agent), newest first.
  api.get('/agents/calls', noNesting, asyncRoute(async (req, res) => {
    res.json({ calls: configDir ? readCalls(configDir, Number(req.query.limit) || 50) : [] });
  }));

  api.post('/agents/:name/orchestration', noNesting, express.json(), asyncRoute(async (req, res) => {
    const sib = await findSibling(req.params.name);
    if (!sib || !supervisor) { res.status(404).json({ error: 'No such agent.' }); return; }
    if (typeof req.body?.allowed !== 'boolean') { res.status(400).json({ error: 'allowed (true/false) is required.' }); return; }
    supervisor.setOrchestrationAllowed(sib.name, req.body.allowed);
    res.json({ ok: true, allowed: req.body.allowed });
  }));

  api.post('/agents/:name/start', noNesting, asyncRoute(async (req, res) => {
    const sib = await findSibling(req.params.name);
    if (!sib || sib.port === null) { res.status(404).json({ error: 'No such agent.' }); return; }
    if (!supervisor) { res.status(400).json({ error: 'Starting agents is not available on this runtime.' }); return; }
    if (supervisor.state(sib.name)?.status === 'running' || supervisor.state(sib.name)?.status === 'starting') {
      res.status(409).json({ error: 'Already running.' }); return;
    }
    if (await pingHealth(sib.port)) { res.status(409).json({ error: `Port ${sib.port} is already in use by a process started outside the dashboard.` }); return; }
    const st = await supervisor.start(sib.name, sib.dir, sib.port);
    res.json({ state: st });
  }));

  api.post('/agents/:name/stop', noNesting, asyncRoute(async (req, res) => {
    const sib = await findSibling(req.params.name);
    if (!sib) { res.status(404).json({ error: 'No such agent.' }); return; }
    await supervisor?.stop(sib.name);
    res.json({ ok: true });
  }));

  api.post('/agents/:name/restart', noNesting, asyncRoute(async (req, res) => {
    const sib = await findSibling(req.params.name);
    if (!sib || sib.port === null) { res.status(404).json({ error: 'No such agent.' }); return; }
    if (!supervisor) { res.status(400).json({ error: 'Restarting agents is not available on this runtime.' }); return; }
    res.json({ state: await supervisor.restart(sib.name, sib.dir, sib.port) });
  }));

  api.get('/agents/:name/logs', noNesting, asyncRoute(async (req, res) => {
    const sib = await findSibling(req.params.name);
    if (!sib) { res.status(404).json({ error: 'No such agent.' }); return; }
    res.json({ log: readLogTail(sib.dir, Number(req.query.lines) || 200) });
  }));

  api.delete('/agents/:name', noNesting, express.json(), asyncRoute(async (req, res) => {
    const sib = await findSibling(req.params.name);
    if (!sib || !configDir) { res.status(404).json({ error: 'No such agent.' }); return; }
    if (req.body?.confirm !== sib.name) { res.status(400).json({ error: 'Type the agent name to confirm deletion.' }); return; }
    if (!sib.managed) { res.status(400).json({ error: 'Only agents created from the dashboard can be deleted here.' }); return; }
    await supervisor?.stop(sib.name);
    const { deleteSiblingAgent } = await import('./agents.js');
    await deleteSiblingAgent(configDir, sib.name);
    res.json({ ok: true });
  }));

  api.post('/agents', noNesting, express.json(), asyncRoute(async (req, res) => {
    if (!configDir) { res.status(400).json({ error: 'Not available on this runtime.' }); return; }
    if (agentCreateInProgress) { res.status(409).json({ error: 'Another agent is already being created - wait for it to finish.' }); return; }

    const { name, model, provider, llmMode, llm: llmBody } = req.body ?? {};
    if (typeof name !== 'string' || !name) { res.status(400).json({ error: 'name is required.' }); return; }
    const ALLOWED_PROVIDERS = ['openai', 'anthropic', 'ollama'] as const;
    if (provider !== undefined && !ALLOWED_PROVIDERS.includes(provider)) {
      res.status(400).json({ error: `provider must be one of: ${ALLOWED_PROVIDERS.join(', ')}` });
      return;
    }

    // Which AI connection the new agent gets: this agent's own ('same'), or one typed in ('custom').
    let llm: AgentLlmOptions | undefined;
    let modelToUse: string | undefined = typeof model === 'string' && model ? model : undefined;
    try {
      if (llmMode === 'same' && opts.configPath) {
        const current = await loadRuntimeConfig(opts.configPath); // decrypted in memory only
        llm = current.llm ? { ...current.llm } : undefined;
        modelToUse = modelToUse ?? current.model;
      } else if (llmMode === 'custom') {
        const b = isPlainObject(llmBody) ? llmBody : {};
        const LLM_PROVIDERS = ['openai', 'anthropic', 'ollama', 'groq'];
        if (b.provider !== undefined && b.provider !== '' && !LLM_PROVIDERS.includes(String(b.provider))) {
          res.status(400).json({ error: `provider must be one of: ${LLM_PROVIDERS.join(', ')}` });
          return;
        }
        let baseURL: string | undefined;
        if (typeof b.baseURL === 'string' && b.baseURL.trim()) {
          try {
            const u = new URL(b.baseURL.trim());
            if (!['http:', 'https:'].includes(u.protocol)) throw new Error('protocol');
            baseURL = u.toString();
          } catch { res.status(400).json({ error: 'Base URL must be a valid http(s) address.' }); return; }
        }
        const apiKey = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
        if (apiKey.length > 500) { res.status(400).json({ error: 'API key is too long.' }); return; }
        llm = {
          provider: b.provider ? (String(b.provider) as AgentLlmOptions['provider']) : undefined,
          baseURL,
          apiKey: apiKey || undefined,
        };
      }
    } catch (err) {
      res.status(400).json({ error: `Could not read this agent's AI settings: ${(err as Error).message}` });
      return;
    }

    agentCreateInProgress = true;
    try {
      const { createSiblingAgent } = await import('./agents.js');
      const result = await createSiblingAgent(configDir, {
        name,
        model: modelToUse,
        provider,
        llm,
      });
      // Bring it up straight away so the user can open it - no pm2, systemd or nginx step.
      let started = false;
      if (supervisor) {
        try { started = (await supervisor.start(result.name, result.dir, result.port)).status === 'running'; } catch { /* reported via status */ }
      }
      res.json({ ...result, started, url: supervisor ? `/a/${result.name}/dashboard/` : null });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    } finally {
      agentCreateInProgress = false;
    }
  }));

  api.get('/tools', (_req, res) => {
    res.json({ tools: opts.agent.getTools().map((t) => ({ name: t.name, description: t.description })) });
  });

  // ── Browser tool (playwright) ──────────────────────────────────────────
  // Enabling "Browser" in Capabilities just flips a config flag - the agent
  // registers the tool either way and only discovers `playwright` is missing
  // when it actually tries to use it, mid-conversation. These let the
  // dashboard catch that upfront instead.

  let playwrightInstallInProgress = false;
  const execFileAsync = promisify(execFile);

  // ── Node.js for optional features ───────────────────────────────────────
  // The browser tool needs Node 20+. If the server's Node is older, install a private Node 20 for THIS agent
  // (in its own folder, no root, nothing else on the machine changes); `svara start` then runs on it.
  let nodeInstall: { state: 'idle' | 'installing' | 'done' | 'error'; message: string } = { state: 'idle', message: '' };

  api.get('/runtime/node', asyncRoute(async (_req, res) => {
    res.json({
      current: process.versions.node,
      required: PRIVATE_NODE_MAJOR,
      supported: nodeMajor() >= PRIVATE_NODE_MAJOR,
      usingPrivate: process.env.SVARA_REEXEC === '1',
      privateVersion: configDir ? await privateNodeVersion(configDir) : null,
      canInstall: !!configDir && !!platformSlug() && !opts.embeddedToken,
      install: nodeInstall,
    });
  }));

  api.post('/runtime/node/install', noNesting, asyncRoute(async (_req, res) => {
    if (!configDir) { res.status(400).json({ error: 'Not available on this runtime.' }); return; }
    if (nodeMajor() >= PRIVATE_NODE_MAJOR) { res.status(400).json({ error: `This server already runs Node.js ${process.versions.node}.` }); return; }
    if (!platformSlug()) { res.status(400).json({ error: `Automatic install is not available on ${process.platform}/${process.arch}. Install Node.js ${PRIVATE_NODE_MAJOR}+ manually.` }); return; }
    if (nodeInstall.state === 'installing') { res.status(409).json({ error: 'An install is already in progress.' }); return; }
    nodeInstall = { state: 'installing', message: 'Starting...' };
    res.json({ started: true });
    installNodeAndRebuild(configDir, { onProgress: (m) => { nodeInstall = { state: 'installing', message: m }; } })
      .then((v) => { nodeInstall = { state: 'done', message: `Node.js ${v} is installed. Restart the runtime to start using it.` }; })
      .catch((e) => { nodeInstall = { state: 'error', message: (e as Error).message }; });
  }));

  api.get('/tools/browser/status', asyncRoute(async (_req, res) => {
    res.json({
      installed: await isPlaywrightInstalled(),
      installing: playwrightInstallInProgress,
      unsupportedReason: playwrightUnsupportedReason(),
    });
  }));

  api.post('/tools/browser/install', asyncRoute(async (_req, res) => {
    if (playwrightInstallInProgress) { res.status(409).json({ error: 'An install is already in progress.' }); return; }
    const unsupported = playwrightUnsupportedReason();
    if (unsupported) { res.status(400).json({ error: unsupported }); return; }
    const cwd = opts.configPath ? path.dirname(opts.configPath) : process.cwd();

    playwrightInstallInProgress = true;
    try {
      // npm/npx must run on the same (private) Node 20 that the runtime itself uses, not the server's old one.
      const env = envWithPrivateNode(cwd);
      await execFileAsync('npm', ['install', 'playwright'], { cwd, timeout: 5 * 60 * 1000, env });
      await execFileAsync('npx', ['playwright', 'install', 'chromium'], { cwd, timeout: 5 * 60 * 1000, env });
      res.json({ installed: await isPlaywrightInstalled() });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    } finally {
      playwrightInstallInProgress = false;
    }
  }));

  // ── Skills ──────────────────────────────────────────────────────────────

  api.get('/skills', asyncRoute(async (_req, res) => {
    const registry = opts.agent.getSkillRegistry();
    if (!registry) { res.json({ enabled: false, skills: [] }); return; }
    res.json({ enabled: true, skills: await registry.list() });
  }));

  // ── Skill catalog (ready-made skills shipped with SvaraJS) ─────────────────────────────
  api.get('/skills/catalog', asyncRoute(async (_req, res) => {
    const registry = opts.agent.getSkillRegistry();
    const installed = new Map((registry ? await registry.list() : []).map((s) => [s.id, s]));
    res.json({
      enabled: !!registry,
      skills: (await listCatalog()).map((s) => ({ ...s, installed: installed.has(s.id), installedVersion: installed.get(s.id)?.version ?? null })),
    });
  }));

  api.post('/skills/catalog/:id/install', express.json(), asyncRoute(async (req, res) => {
    const registry = opts.agent.getSkillRegistry();
    if (!registry) { res.status(400).json({ error: 'Skills are not enabled on this agent.' }); return; }
    try {
      res.status(201).json(await installFromCatalog(registry, req.params.id, { overwrite: req.body?.update === true }));
    } catch (err) {
      res.status(/already installed/.test((err as Error).message) ? 409 : 400).json({ error: (err as Error).message });
    }
  }));

  // ── Plugins ────────────────────────────────────────────────────────────────────────────
  api.get('/plugins', asyncRoute(async (_req, res) => {
    const raw = opts.configPath ? await readRawConfig(opts.configPath).catch(() => ({})) as { plugins?: Array<{ module: string; enabled?: boolean }> } : {};
    const loaded = opts.agent.listPlugins();
    res.json({
      plugins: loaded,
      configured: (raw.plugins ?? []).map((p) => ({
        module: p.module,
        enabled: p.enabled !== false,
        loaded: loaded.some((l) => l.source === p.module && !l.error),
        error: loaded.find((l) => l.source === p.module)?.error ?? opts.pluginLoadErrors?.find((e) => e.module === p.module)?.error ?? null,
      })),
    });
  }));

  api.put('/plugins', express.json(), asyncRoute(async (req, res) => {
    if (!opts.configPath) { res.status(400).json({ error: 'No config file.' }); return; }
    const list = Array.isArray(req.body?.plugins) ? req.body.plugins : null;
    if (!list) { res.status(400).json({ error: 'plugins must be a list.' }); return; }
    const plugins = list.map((p: { module?: unknown; enabled?: unknown; options?: unknown }) => ({
      module: String(p.module ?? '').trim(),
      enabled: p.enabled !== false,
      ...(p.options && typeof p.options === 'object' ? { options: p.options as Record<string, unknown> } : {}),
    })).filter((p: { module: string }) => p.module);
    const current = await readRawConfig(opts.configPath);
    await saveRuntimeConfig(opts.configPath, { ...current, plugins });
    res.json({ saved: true, restartRequired: true });
  }));

  api.get('/skills/:id', asyncRoute(async (req, res) => {
    const registry = opts.agent.getSkillRegistry();
    const skill = await registry?.get(req.params.id);
    if (!skill) { res.status(404).json({ error: 'Not found' }); return; }
    res.json(skill);
  }));

  api.post('/skills', express.json(), asyncRoute(async (req, res) => {
    const registry = opts.agent.getSkillRegistry();
    if (!registry) { res.status(400).json({ error: 'Skills are not enabled on this agent.' }); return; }
    try {
      const { id, body, ...rest } = req.body ?? {};
      await registry.create(id, frontmatterFromRequest(rest) as SkillFrontmatter, body ?? '');
      res.status(201).json({ created: id });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  api.put('/skills/:id', express.json(), asyncRoute(async (req, res) => {
    const registry = opts.agent.getSkillRegistry();
    if (!registry) { res.status(400).json({ error: 'Skills are not enabled on this agent.' }); return; }
    try {
      const { body, ...rest } = req.body ?? {};
      await registry.edit(req.params.id, { frontmatter: frontmatterFromRequest(rest), body });
      res.json({ edited: req.params.id });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  api.delete('/skills/:id', asyncRoute(async (req, res) => {
    const registry = opts.agent.getSkillRegistry();
    if (!registry) { res.status(400).json({ error: 'Skills are not enabled on this agent.' }); return; }
    try {
      await registry.delete(req.params.id);
      res.json({ deleted: req.params.id });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  // ── Skill resource files (references/templates/scripts/assets) ──────────

  api.get('/skills/:id/resources/:dir/:filename', asyncRoute(async (req, res) => {
    const registry = opts.agent.getSkillRegistry();
    if (!registry) { res.status(400).json({ error: 'Skills are not enabled on this agent.' }); return; }
    try {
      const content = await registry.readResourceFile(req.params.id, req.params.dir as never, req.params.filename);
      res.json({ content });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  api.put('/skills/:id/resources/:dir/:filename', express.json(), asyncRoute(async (req, res) => {
    const registry = opts.agent.getSkillRegistry();
    if (!registry) { res.status(400).json({ error: 'Skills are not enabled on this agent.' }); return; }
    try {
      await registry.writeResourceFile(req.params.id, req.params.dir as never, req.params.filename, String(req.body?.content ?? ''));
      res.json({ written: req.params.filename });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  api.delete('/skills/:id/resources/:dir/:filename', asyncRoute(async (req, res) => {
    const registry = opts.agent.getSkillRegistry();
    if (!registry) { res.status(400).json({ error: 'Skills are not enabled on this agent.' }); return; }
    try {
      await registry.removeResourceFile(req.params.id, req.params.dir as never, req.params.filename);
      res.json({ removed: req.params.filename });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  // ── Memory (MEMORY.md / USER.md) ───────────────────────────────────────

  api.get('/memory', asyncRoute(async (_req, res) => {
    const memory = opts.agent.getLearningMemory();
    if (!memory) { res.json({ enabled: false }); return; }
    res.json({ enabled: true, ...(await memory.load()) });
  }));

  api.put('/memory/:file', express.json(), asyncRoute(async (req, res) => {
    const memory = opts.agent.getLearningMemory();
    if (!memory) { res.status(400).json({ error: 'Learning memory is not enabled on this agent.' }); return; }
    const file = req.params.file === 'user' ? 'USER.md' : req.params.file === 'agent' ? 'MEMORY.md' : null;
    if (!file) { res.status(400).json({ error: 'file must be "agent" or "user".' }); return; }
    try {
      await memory.setRaw(file, String(req.body?.content ?? ''));
      res.json({ saved: file });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  // ── Cron ────────────────────────────────────────────────────────────────
  // Jobs live in two places that have to stay in sync: opts.scheduler (the
  // in-process node-cron tasks actually running) and svara.config.json's
  // "cron" array (so jobs survive a restart). The scheduler is the source of
  // truth for what's running right now; every create/delete also patches the
  // config file, best-effort, when opts.configPath is available.

  api.get('/cron', (_req, res) => {
    res.json({ enabled: !!opts.scheduler, jobs: opts.scheduler?.list() ?? [] });
  });

  api.post('/cron', express.json(), asyncRoute(async (req, res) => {
    if (!opts.scheduler) { res.status(400).json({ error: 'Cron is not enabled on this runtime.' }); return; }
    try {
      const { schedule, prompt, id, name, skills, deliverTo } = req.body ?? {};
      const validDeliverTo = deliverTo && typeof deliverTo === 'object' && deliverTo.channel && deliverTo.target
        ? { channel: String(deliverTo.channel) as ChannelName, target: String(deliverTo.target) }
        : undefined;
      const extra = {
        name: name ? String(name) : undefined,
        skills: Array.isArray(skills) ? skills.map(String) : undefined,
        deliverTo: validDeliverTo,
      };
      const record = opts.scheduler.create(String(schedule), String(prompt), id ? String(id) : undefined, extra);
      if (opts.configPath && !opts.scheduler.persists) {
        const current = await readRawConfig(opts.configPath);
        const cronList = Array.isArray(current.cron) ? [...current.cron as unknown[]] : [];
        cronList.push({ id: record.id, schedule: record.expression, prompt: record.prompt, name: record.name, skills: record.skills, deliverTo: record.deliverTo });
        await saveRuntimeConfig(opts.configPath, { ...current, cron: cronList });
      }
      res.status(201).json(record);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  api.delete('/cron/:id', asyncRoute(async (req, res) => {
    if (!opts.scheduler) { res.status(400).json({ error: 'Cron is not enabled on this runtime.' }); return; }
    const deleted = opts.scheduler.delete(req.params.id);
    if (!deleted) { res.status(404).json({ error: 'Not found' }); return; }
    if (opts.configPath && !opts.scheduler.persists) {
      const current = await readRawConfig(opts.configPath);
      const cronList = Array.isArray(current.cron)
        ? (current.cron as Array<{ id?: string }>).filter((j) => j.id !== req.params.id)
        : [];
      await saveRuntimeConfig(opts.configPath, { ...current, cron: cronList });
    }
    res.json({ deleted: req.params.id });
  }));

  // Change, pause or resume a job. Only on schedulers that persist their own changes (the standalone runtime).
  api.patch('/cron/:id', express.json(), asyncRoute(async (req, res) => {
    if (!opts.scheduler?.persists) { res.status(400).json({ error: 'Editing scheduled tasks is not available on this runtime.' }); return; }
    const b = req.body ?? {};
    try {
      const deliverTo = b.deliverTo === null ? null
        : b.deliverTo && typeof b.deliverTo === 'object' && b.deliverTo.channel && b.deliverTo.target
          ? { channel: String(b.deliverTo.channel) as ChannelName, target: String(b.deliverTo.target) }
          : undefined;
      const record = opts.scheduler.update(req.params.id, {
        schedule: b.schedule !== undefined ? String(b.schedule) : undefined,
        prompt: b.prompt !== undefined ? String(b.prompt) : undefined,
        name: b.name !== undefined ? String(b.name) : undefined,
        skills: Array.isArray(b.skills) ? b.skills.map(String) : undefined,
        deliverTo,
        paused: b.paused !== undefined ? !!b.paused : undefined,
      });
      res.json(record);
    } catch (err) {
      res.status(/not found/i.test((err as Error).message) ? 404 : 400).json({ error: (err as Error).message });
    }
  }));

  // Run a job now as a test; answers once the run finished.
  api.post('/cron/:id/run', asyncRoute(async (req, res) => {
    if (!opts.scheduler) { res.status(400).json({ error: 'Cron is not enabled on this runtime.' }); return; }
    if (!opts.scheduler.get(req.params.id)) { res.status(404).json({ error: 'Not found' }); return; }
    const response = await opts.scheduler.runNow(req.params.id);
    const job = opts.scheduler.get(req.params.id);
    res.json(response === null ? { ok: false, error: job?.lastError || 'The run failed.' } : { ok: true, response });
  }));

  // ── Pending approvals (dangerous terminal_exec commands) ──────────────────

  api.get('/approvals', (_req, res) => {
    res.json({ enabled: !!opts.approvalQueue, pending: opts.approvalQueue?.list() ?? [] });
  });

  api.post('/approvals/:id/respond', express.json(), (req, res) => {
    if (!opts.approvalQueue) { res.status(400).json({ error: 'No approval queue on this runtime.' }); return; }
    const approved = Boolean(req.body?.approved);
    const ok = opts.approvalQueue.respond(req.params.id, approved);
    if (!ok) { res.status(404).json({ error: 'Not found (already resolved or unknown id).' }); return; }
    res.json({ id: req.params.id, approved });
  });

  // ── Knowledge (RAG documents) ──────────────────────────────────────────

  api.get('/knowledge', asyncRoute(async (_req, res) => {
    res.json({ documents: await opts.agent.listKnowledgeDocuments() });
  }));

  api.post('/knowledge', upload.single('file'), asyncRoute(async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded, or its extension is not supported (.txt .md .mdx .rst .csv .log .jsonl .pdf .docx).' });
      return;
    }
    await fs.promises.mkdir(knowledgeDir, { recursive: true });
    // Strip any directory components multer left in - only the basename is trusted.
    const safeName = path.basename(req.file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
    const targetPath = validateWithinDir(safeName, knowledgeDir);
    await fs.promises.writeFile(targetPath, req.file.buffer);

    const before = await opts.agent.listKnowledgeDocuments();
    await opts.agent.addKnowledge(targetPath);
    const documents = await opts.agent.listKnowledgeDocuments();

    // addKnowledge() logs and swallows embedding-provider failures internally
    // (so a broken "knowledge" config at boot doesn't crash the whole agent) -
    // which means a failed embed call looks identical to success from here.
    // Detect it by checking whether anything actually got indexed, and surface
    // a real error instead of a false-positive 201.
    if (documents.length === before.length) {
      await fs.promises.unlink(targetPath).catch(() => {});
      res.status(502).json({
        error: 'Upload saved, but indexing failed (no chunks were added) - check the server log. ' +
          'This usually means the embeddings provider isn\'t configured - go to Settings > AI Provider > ' +
          'Embeddings and set a real API key (OpenAI) or switch to Ollama (needs no key).',
      });
      return;
    }

    res.status(201).json({ documents });
  }));

  api.delete('/knowledge/:documentId', asyncRoute(async (req, res) => {
    const documents = await opts.agent.listKnowledgeDocuments();
    const doc = documents.find((d) => d.documentId === req.params.documentId);
    if (!doc) { res.status(404).json({ error: 'Not found' }); return; }
    await opts.agent.removeKnowledgeDocument(req.params.documentId);
    // Only ever delete the physical file if it's one we manage ourselves
    // (inside knowledgeDir) - never touch a path from an external knowledge folder.
    try {
      const resolved = path.resolve(doc.source);
      if (resolved.startsWith(`${path.resolve(knowledgeDir)}${path.sep}`)) {
        await fs.promises.unlink(resolved);
      }
    } catch {
      // Best-effort - the chunks are already removed either way.
    }
    res.json({ deleted: req.params.documentId });
  }));

  // ── MCP (Model Context Protocol servers) ───────────────────────────────

  api.get('/mcp/registry', asyncRoute(async (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    try {
      res.json({ results: await searchMcpRegistry(search) });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  }));

  api.get('/mcp/servers', (_req, res) => {
    res.json({ enabled: !!opts.mcpManager, servers: opts.mcpManager?.list() ?? [] });
  });

  api.post('/mcp/servers', express.json(), asyncRoute(async (req, res) => {
    if (!opts.mcpManager) { res.status(400).json({ error: 'MCP is not enabled on this runtime.' }); return; }

    let config: McpServerConfig;
    try {
      const body = req.body ?? {};
      if (body.source === 'registry') {
        const resolved = await resolveRegistryServer(String(body.registryName));
        // Some registry entries need a secret (an API key env var for a
        // stdio package, an auth header for a remote) to actually work -
        // the marketplace UI collects those and passes them here rather
        // than the registry resolving them (the registry never has them).
        const transport = resolved.transport.type === 'stdio'
          ? { ...resolved.transport, env: { ...resolved.transport.env, ...(body.secrets as Record<string, string> | undefined) } }
          : { ...resolved.transport, headers: { ...resolved.transport.headers, ...(body.secrets as Record<string, string> | undefined) } };
        config = {
          id: String(body.id || body.registryName).replace(/[^a-zA-Z0-9_-]/g, '_'),
          name: String(body.name || resolved.name),
          transport,
        };
      } else {
        if (!body.id || !body.name || !body.transport) {
          res.status(400).json({ error: 'id, name, and transport are required for a manual MCP server.' });
          return;
        }
        config = { id: String(body.id), name: String(body.name), transport: body.transport };
      }
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }

    try {
      const status = await opts.mcpManager.connect(config);
      if (opts.configPath) {
        const current = await readRawConfig(opts.configPath);
        const servers = Array.isArray(current.mcpServers) ? [...current.mcpServers as unknown[]] : [];
        servers.push(config);
        await saveRuntimeConfig(opts.configPath, { ...current, mcpServers: servers });
      }
      res.status(201).json(status);
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  }));

  api.delete('/mcp/servers/:id', asyncRoute(async (req, res) => {
    if (!opts.mcpManager) { res.status(400).json({ error: 'MCP is not enabled on this runtime.' }); return; }
    const deleted = await opts.mcpManager.disconnect(req.params.id);
    if (!deleted) { res.status(404).json({ error: 'Not found' }); return; }
    if (opts.configPath) {
      const current = await readRawConfig(opts.configPath);
      const servers = Array.isArray(current.mcpServers)
        ? (current.mcpServers as Array<{ id?: string }>).filter((s) => s.id !== req.params.id)
        : [];
      await saveRuntimeConfig(opts.configPath, { ...current, mcpServers: servers });
    }
    res.json({ deleted: req.params.id });
  }));

  // ── Svaramind (guided connect on top of the generic MCP client above) ────
  // A dedicated flow instead of "Add manually": knows Svaramind's MCP URL,
  // and after connecting lets the user pick a workspace once (pinned via
  // McpManager.pinParameter()) instead of the agent guessing/asking every call.

  // Starts the OAuth dance: register a fresh client, generate PKCE + state,
  // stash them (keyed by state) for the unauthenticated callback above to
  // pick up, and hand the frontend a URL to open - Svaramind's own hosted
  // login page, never anything SvaraJS renders itself.
  api.post('/svaramind/oauth/start', asyncRoute(async (req, res) => {
    if (!opts.mcpManager) { res.status(400).json({ error: 'MCP is not enabled on this runtime.' }); return; }
    try {
      cleanupExpiredSvaramindFlows();
      const redirectUri = `${publicBaseOf(req) ?? `${req.protocol}://${req.get('host')}`}/svaramind/oauth/callback`;
      const clientId = await registerOAuthClient(redirectUri);
      const { verifier, challenge } = generatePkce();
      const state = generateState();
      pendingSvaramindFlows.set(state, { codeVerifier: verifier, clientId, redirectUri, createdAt: Date.now() });
      res.json({ authorizeUrl: buildAuthorizeUrl({ clientId, redirectUri, codeChallenge: challenge, state }) });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  }));

  // Checks a mailbox before it is saved: { address, password, imapHost, smtpHost, ... } (a saved password is used when "[set]")
  api.post('/tools/email/test', express.json(), asyncRoute(async (req, res) => {
    const b = { ...(req.body ?? {}) } as EmailConfig;
    if ((!b.password || b.password === '[set]') && opts.configPath) {
      const saved = (await loadRuntimeConfig(opts.configPath)).tools.email;
      if (saved?.password) b.password = saved.password;
    }
    if (!b.address || !b.password || !b.imapHost || !b.smtpHost) { res.status(400).json({ ok: false, message: 'Address, password, IMAP server and SMTP server are required.' }); return; }
    try {
      res.json({ ok: true, message: await testEmailConfig(b) });
    } catch (err) {
      res.json({ ok: false, message: (err as Error).message });
    }
  }));

  // One-click sign-in for any remote MCP app that supports OAuth: { url, id?, name? } -> { authorizeUrl }
  api.post('/mcp/oauth/start', express.json(), asyncRoute(async (req, res) => {
    if (!opts.mcpManager) { res.status(400).json({ error: 'MCP is not enabled on this runtime.' }); return; }
    const b = req.body ?? {};
    let url: URL;
    try { url = new URL(String(b.url || '')); } catch { res.status(400).json({ error: 'A valid https URL of the app\'s MCP server is required.' }); return; }
    if (url.protocol !== 'https:') { res.status(400).json({ error: 'Only https MCP servers can be connected with a sign-in.' }); return; }
    const id = String(b.id || url.hostname.replace(/^mcp\./, '').split('.')[0]).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40) || 'app';
    const name = String(b.name || id).slice(0, 60);
    try {
      cleanupExpiredAppFlows();
      const info = await discoverOAuth(url.toString());
      const redirectUri = `${publicBaseOf(req) ?? `${req.protocol}://${req.get('host')}`}/mcp/oauth/callback`;
      const client = await registerClient(info, redirectUri, b.clientName ? String(b.clientName).slice(0, 60) : 'SvaraJS');
      const { verifier, challenge } = pkcePair();
      const state = newState();
      pendingAppFlows.set(state, { id, name, url: url.toString(), verifier, clientId: client.clientId, clientSecret: client.clientSecret, tokenEndpoint: info.tokenEndpoint, resource: info.resource, redirectUri, createdAt: Date.now() });
      res.json({ authorizeUrl: authorizeUrl(info, { clientId: client.clientId, redirectUri, challenge, state }), id });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  }));

  api.get('/svaramind/workspaces', asyncRoute(async (_req, res) => {
    if (!opts.mcpManager?.isConnected(SVARAMIND_SERVER_ID)) { res.status(400).json({ error: 'Svaramind is not connected.' }); return; }
    try {
      const workspaces = await listSvaramindWorkspaces(opts.mcpManager);
      res.json({ workspaces, appUrl: SVARAMIND_APP_URL });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  }));

  api.post('/svaramind/workspace', express.json(), asyncRoute(async (req, res) => {
    if (!opts.mcpManager?.isConnected(SVARAMIND_SERVER_ID)) { res.status(400).json({ error: 'Svaramind is not connected.' }); return; }
    const { workspaceId } = req.body ?? {};
    if (!workspaceId || typeof workspaceId !== 'string') { res.status(400).json({ error: 'workspaceId is required.' }); return; }
    try {
      const status = setSvaramindWorkspace(opts.mcpManager, workspaceId);
      if (opts.configPath) {
        const current = await readRawConfig(opts.configPath);
        const servers = Array.isArray(current.mcpServers) ? [...current.mcpServers as Array<Record<string, unknown>>] : [];
        const idx = servers.findIndex((s) => s.id === SVARAMIND_SERVER_ID);
        if (idx >= 0) servers[idx] = { ...servers[idx], pinnedParams: { workspace_id: workspaceId } };
        await saveRuntimeConfig(opts.configPath, { ...current, mcpServers: servers });
      }
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }));

  // Safety net: any handler above that still throws (or a bug in a future one) ends up
  // here instead of crashing the process - see the asyncRoute note at the top of this file.
  api.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Internal Server Error' });
  });

  expressApp.use('/api/auth', authRouter);
  expressApp.use('/api', api);
}

/** Never send a real secret value to the dashboard - see security/secretFields.ts for the field list. */
/** Never send password hashes or the access token to the browser - only account emails. */
function stripDashboardAuth(value: unknown): unknown {
  if (!isPlainObject(value) || !isPlainObject(value.dashboard)) return value;
  const { users, token, ...rest } = value.dashboard as Record<string, unknown>;
  return {
    ...value,
    dashboard: {
      ...rest,
      ...(token ? { token: '[set]' } : {}),
      ...(Array.isArray(users) ? { users: users.map((u) => ({ email: (u as DashboardUser).email })) } : {}),
    },
  };
}

export function redactSecrets(value: unknown): unknown {
  return mapSecretFields(value, () => '[set]');
}

/**
 * Merges a Settings-form submission onto the existing raw config. Tool
 * toggles are booleans from the form - if a tool was already configured as
 * a richer object (e.g. `{ rootDir: "..." }`), re-enabling it with `true`
 * preserves that object instead of downgrading it to a bare boolean.
 */
/**
 * Merges `updates` onto `current` field-by-field, treating an incoming
 * '[set]' as "keep the existing value" rather than overwriting it with the
 * literal placeholder - '[set]' is what GET /api/config sends back in place
 * of a real secret (see redactSecrets), so an untouched secret field
 * round-trips as that string on save unless we special-case it here.
 */
function mergeFieldsPreservingSetPlaceholder(current: Record<string, unknown>, updates: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...current };
  for (const [field, value] of Object.entries(updates)) {
    merged[field] = value === '[set]' ? current[field] : value;
  }
  return merged;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Where browsers reach this runtime from outside, when a hosting proxy in front of it says so (header
 * X-Svara-Public-Base, an https URL that may include a path prefix). Used for OAuth redirect URIs, which must point
 * back through that proxy. Only an authenticated dashboard call reads it.
 */
export function publicBaseOf(req: { get(name: string): string | undefined }): string | null {
  const raw = req.get('x-svara-public-base');
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.search || url.hash) return null;
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

/**
 * The app's global JSON parser may already have consumed a request body before the sibling proxy sees it. Returns
 * the parsed body re-serialized for forwarding, or null when the raw stream is still unread and can be piped as is
 * (piping a consumed stream would leave the child waiting for the declared Content-Length until it aborts).
 */
export function parsedBodyReplay(req: { _body?: boolean; body?: unknown }): Buffer | null {
  return req._body === true ? Buffer.from(JSON.stringify(req.body ?? {})) : null;
}

export function mergeConfigUpdates(current: Record<string, unknown>, updates: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...current, ...updates };

  if (updates.tools && typeof updates.tools === 'object') {
    const currentTools = (current.tools as Record<string, unknown>) ?? {};
    const updateTools = updates.tools as Record<string, unknown>;
    const mergedTools: Record<string, unknown> = { ...currentTools };
    for (const key of ['terminal', 'filesystem', 'web', 'browser', 'email', 'computer']) {
      if (!(key in updateTools)) continue;
      const newVal = updateTools[key];
      const oldVal = currentTools[key];
      // The mailbox is an object or nothing: switching it off removes it (and its stored password)
      if (key === 'email' && !newVal) { delete mergedTools.email; continue; }
      if (newVal === true && oldVal && typeof oldVal === 'object') {
        // Re-toggling on with a bare `true` (the Capabilities page's simple
        // switch) - keep the richer object (e.g. web's searchApiKey) as-is.
        mergedTools[key] = oldVal;
      } else if (isPlainObject(newVal)) {
        // A settings form submitting actual option fields (e.g. web's
        // provider/searchApiKey/googleApiKey) - merge field-by-field so an
        // untouched '[set]' secret round-trips onto the existing encrypted
        // value instead of being written back as the literal placeholder.
        mergedTools[key] = mergeFieldsPreservingSetPlaceholder(
          isPlainObject(oldVal) ? oldVal : {},
          newVal
        );
      } else {
        mergedTools[key] = newVal;
      }
    }
    merged.tools = mergedTools;
  }

  if (updates.llm && typeof updates.llm === 'object') {
    merged.llm = mergeFieldsPreservingSetPlaceholder(
      (current.llm as Record<string, unknown>) ?? {},
      updates.llm as Record<string, unknown>
    );
  }

  if (updates.media && typeof updates.media === 'object') {
    const cur = isPlainObject(current.media) ? current.media : {};
    const upd = updates.media as Record<string, unknown>;
    const out = mergeFieldsPreservingSetPlaceholder(cur, upd);
    // nested sections are merged too, so saving only "voice" settings keeps the video model
    for (const k of ['transcription', 'speech', 'video']) {
      if (isPlainObject(upd[k])) out[k] = { ...(isPlainObject(cur[k]) ? cur[k] : {}), ...upd[k] };
    }
    merged.media = out;
  }
  if (updates.voice && typeof updates.voice === 'object') {
    merged.voice = { ...(isPlainObject(current.voice) ? current.voice : {}), ...(updates.voice as Record<string, unknown>) };
  }

  if (updates.embeddings && typeof updates.embeddings === 'object') {
    merged.embeddings = mergeFieldsPreservingSetPlaceholder(
      (current.embeddings as Record<string, unknown>) ?? {},
      updates.embeddings as Record<string, unknown>
    );
  }

  if (typeof updates.apiKey === 'string') {
    merged.apiKey = updates.apiKey === '[set]' ? current.apiKey : updates.apiKey;
  }

  if (updates.dashboard && typeof updates.dashboard === 'object') {
    const currentDashboard = typeof current.dashboard === 'object' && current.dashboard !== null
      ? current.dashboard as Record<string, unknown>
      : {};
    merged.dashboard = mergeFieldsPreservingSetPlaceholder(currentDashboard, updates.dashboard as Record<string, unknown>);
  }

  if (updates.channels && typeof updates.channels === 'object') {
    const currentChannels = (current.channels as Record<string, unknown>) ?? {};
    const updateChannels = updates.channels as Record<string, unknown>;
    const mergedChannels: Record<string, unknown> = { ...currentChannels };
    for (const [channelName, channelUpdate] of Object.entries(updateChannels)) {
      // Explicit "disconnect this channel" signal from the dashboard - the
      // schema's channel fields are `.optional()` (undefined), not
      // `.nullable()`, so a channel is cleared by omitting the key
      // entirely, not by writing a literal null into it.
      if (channelUpdate === null) {
        delete mergedChannels[channelName];
        continue;
      }
      if (typeof channelUpdate !== 'object') {
        mergedChannels[channelName] = channelUpdate;
        continue;
      }
      mergedChannels[channelName] = mergeFieldsPreservingSetPlaceholder(
        (currentChannels[channelName] as Record<string, unknown>) ?? {},
        channelUpdate as Record<string, unknown>
      );
    }
    merged.channels = mergedChannels;
  }

  return merged;
}

/** Maps the dashboard's flat skill form fields onto SkillFrontmatter's nested shape. */
function frontmatterFromRequest(body: Record<string, unknown>): Partial<SkillFrontmatter> {
  const { name, description, version, license, platforms, tags, relatedSkills, envVars } = body;
  const hasMetadata = tags !== undefined || relatedSkills !== undefined;
  const hasPrerequisites = envVars !== undefined;
  return {
    name: name as string,
    description: description as string,
    version: version as string | undefined,
    license: license as string | undefined,
    platforms: platforms as SkillFrontmatter['platforms'],
    prerequisites: hasPrerequisites ? { env_vars: envVars as string[] } : undefined,
    metadata: hasMetadata ? { tags: tags as string[] | undefined, related_skills: relatedSkills as string[] | undefined } : undefined,
  };
}
