/**
 * @module plugins
 * SvaraJS - plugin SDK
 *
 * A plugin is a small module that extends an agent without forking SvaraJS: it can add tools and context providers,
 * watch or change messages, replies and tool calls, and serve its own HTTP routes (webhooks, small pages).
 *
 * @example plugins/stock-alert/index.mjs
 * ```js
 * import { definePlugin } from '@yesvara/svara';
 *
 * export default definePlugin({
 *   name: 'stock-alert',
 *   version: '1.0.0',
 *   description: 'Tells the agent the current stock of a product',
 *   setup(api) {
 *     api.addTool({
 *       name: 'stock_lookup',
 *       description: 'How many units of a product are in stock',
 *       parameters: { sku: { type: 'string', description: 'Product code', required: true } },
 *       run: async ({ sku }) => ({ sku, units: await myInventory.count(sku) }),
 *     });
 *     api.on('toolCall', (call) => {
 *       if (call.name === 'terminal_exec' && /rm -rf/.test(String(call.args.command))) return { block: 'Not on this server.' };
 *     });
 *     api.route('post', '/webhook', (req, res) => { res.json({ ok: true }); });
 *   },
 * });
 * ```
 *
 * Library mode: `await agent.use(plugin, options)`. Standalone (`svara start`): list it under `plugins` in
 * svara.config.json (`{ "module": "./plugins/stock-alert/index.mjs", "options": {...} }`), or scaffold one with
 * `svara plugin new <name>`. A plugin runs with the agent's own permissions: install only code you trust.
 */

import fs from 'fs/promises';
import path from 'path';
import type { RequestHandler } from 'express';
import type { Tool } from '../types.js';
import type { ContextProvider } from '../core/types.js';

export interface MessageEvent {
  text: string;
  sessionId: string;
  userId: string;
  channel?: string;
}

export interface ReplyEvent {
  text: string;
  sessionId: string;
  userId: string;
  channel?: string;
  /** Message the reply answers. */
  message: string;
  toolsUsed: string[];
}

export interface ToolCallEvent {
  name: string;
  args: Record<string, unknown>;
  sessionId: string;
}

export interface ToolResultEvent extends ToolCallEvent {
  result: unknown;
  error?: string;
}

/** What a hook may return to change things; returning nothing leaves them as they are. */
export interface PluginHooks {
  /** Before the agent reads a message: return `{ text }` to change it (e.g. expand a shortcut, redact something). */
  message: (e: MessageEvent) => void | { text?: string } | Promise<void | { text?: string }>;
  /** After the agent wrote its answer, before it is saved and sent: return `{ text }` to change it. */
  reply: (e: ReplyEvent) => void | { text?: string } | Promise<void | { text?: string }>;
  /** Before a tool runs: `{ block: reason }` stops it (the agent is told why), `{ args }` replaces the arguments. */
  toolCall: (e: ToolCallEvent) => void | { block?: string; args?: Record<string, unknown> } | Promise<void | { block?: string; args?: Record<string, unknown> }>;
  /** After a tool ran: `{ result }` replaces what the agent sees. */
  toolResult: (e: ToolResultEvent) => void | { result?: unknown } | Promise<void | { result?: unknown }>;
}

export type HookName = keyof PluginHooks;
export type HttpMethod = 'get' | 'post' | 'put' | 'delete';

export interface PluginRoute {
  plugin: string;
  method: HttpMethod;
  /** Path below /plugins/<plugin name>. */
  path: string;
  handler: RequestHandler;
}

export interface PluginApi<O = Record<string, unknown>> {
  /** The `options` given in the config (or to agent.use). */
  readonly options: O;
  readonly agentName: string;
  /** A folder of its own for files and state: <agent folder>/.svara/plugins/<name>. Created on first use. */
  readonly dataDir: string;
  log(...args: unknown[]): void;
  addTool(tool: Tool): void;
  addContextProvider(provider: ContextProvider): void;
  on<K extends HookName>(hook: K, fn: PluginHooks[K]): void;
  /** Serves `method path` at /plugins/<name><path> on the agent's HTTP server (standalone runtime). Public: check auth yourself. */
  route(method: HttpMethod, routePath: string, handler: RequestHandler): void;
}

export interface SvaraPlugin<O = Record<string, unknown>> {
  /** Unique id: lowercase letters, digits and dashes. */
  name: string;
  version?: string;
  description?: string;
  setup(api: PluginApi<O>): void | Promise<void>;
  /** Called when the agent stops. */
  teardown?(): void | Promise<void>;
}

/** Identity helper that gives plugin authors type checking and autocomplete. */
export function definePlugin<O = Record<string, unknown>>(plugin: SvaraPlugin<O>): SvaraPlugin<O> {
  return plugin;
}

export const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,48}$/;

export interface LoadedPlugin {
  name: string;
  version?: string;
  description?: string;
  tools: string[];
  hooks: HookName[];
  routes: string[];
  source?: string;
  error?: string;
  teardown?: () => void | Promise<void>;
}

/** What an agent needs to host plugins (implemented by SvaraAgent). */
export interface PluginHost {
  readonly name: string;
  addTool(tool: Tool): unknown;
  addContextProvider(provider: ContextProvider): unknown;
}

/** Hook lists and routes of every plugin on one agent, run in the order the plugins were added. */
export class PluginManager {
  private readonly hooks: { [K in HookName]: Array<{ plugin: string; fn: PluginHooks[K] }> } = { message: [], reply: [], toolCall: [], toolResult: [] };
  readonly routes: PluginRoute[] = [];
  readonly loaded: LoadedPlugin[] = [];

  constructor(private readonly host: PluginHost, private readonly baseDir: string = process.cwd()) {}

  has(hook: HookName): boolean {
    return this.hooks[hook].length > 0;
  }

  async use<O>(plugin: SvaraPlugin<O>, options?: O, source?: string): Promise<LoadedPlugin> {
    if (!plugin || typeof plugin.setup !== 'function') throw new Error('[SvaraJS] A plugin must be an object with a setup(api) function (use definePlugin).');
    if (!PLUGIN_NAME.test(String(plugin.name))) throw new Error(`[SvaraJS] Plugin name "${plugin.name}" must be lowercase letters, digits and dashes.`);
    if (this.loaded.some((p) => p.name === plugin.name && !p.error)) throw new Error(`[SvaraJS] Plugin "${plugin.name}" is already loaded.`);
    const info: LoadedPlugin = { name: plugin.name, version: plugin.version, description: plugin.description, tools: [], hooks: [], routes: [], source };
    const dataDir = path.join(this.baseDir, '.svara', 'plugins', plugin.name);
    const api: PluginApi<O> = {
      options: (options ?? {}) as O,
      agentName: this.host.name,
      get dataDir() { void fs.mkdir(dataDir, { recursive: true }).catch(() => {}); return dataDir; },
      log: (...args) => console.log(`[plugin:${plugin.name}]`, ...args),
      addTool: (tool) => { this.host.addTool(tool); info.tools.push(tool.name); },
      addContextProvider: (p) => { this.host.addContextProvider({ ...p, name: p.name || plugin.name }); },
      on: (hook, fn) => {
        if (!(hook in this.hooks)) throw new Error(`[SvaraJS] Unknown plugin hook "${String(hook)}". Use message, reply, toolCall or toolResult.`);
        (this.hooks[hook] as Array<{ plugin: string; fn: unknown }>).push({ plugin: plugin.name, fn });
        if (!info.hooks.includes(hook)) info.hooks.push(hook);
      },
      route: (method, routePath, handler) => {
        const m = String(method).toLowerCase() as HttpMethod;
        if (!['get', 'post', 'put', 'delete'].includes(m)) throw new Error(`[SvaraJS] Plugin route method must be get, post, put or delete.`);
        const p = `/${String(routePath).replace(/^\/+/, '')}`;
        this.routes.push({ plugin: plugin.name, method: m, path: p, handler });
        info.routes.push(`${m.toUpperCase()} /plugins/${plugin.name}${p}`);
      },
    };
    try {
      await plugin.setup(api);
      info.teardown = plugin.teardown?.bind(plugin);
    } catch (err) {
      info.error = (err as Error).message;
      console.error(`[@yesvara/svara] plugin "${plugin.name}" failed to start: ${info.error}`);
    }
    this.loaded.push(info);
    return info;
  }

  /** Runs the message hooks; returns the (possibly changed) text. A failing hook is logged and skipped. */
  async onMessage(e: MessageEvent): Promise<string> {
    let text = e.text;
    for (const h of this.hooks.message) {
      try { const out = await h.fn({ ...e, text }); if (out && typeof out.text === 'string') text = out.text; }
      catch (err) { console.error(`[plugin:${h.plugin}] message hook failed: ${(err as Error).message}`); }
    }
    return text;
  }

  async onReply(e: ReplyEvent): Promise<string> {
    let text = e.text;
    for (const h of this.hooks.reply) {
      try { const out = await h.fn({ ...e, text }); if (out && typeof out.text === 'string') text = out.text; }
      catch (err) { console.error(`[plugin:${h.plugin}] reply hook failed: ${(err as Error).message}`); }
    }
    return text;
  }

  /** null = run it with these args; a string = blocked with this reason. */
  async onToolCall(e: ToolCallEvent): Promise<{ args: Record<string, unknown>; blocked?: string }> {
    let args = e.args;
    for (const h of this.hooks.toolCall) {
      try {
        const out = await h.fn({ ...e, args });
        if (out?.block) return { args, blocked: `Blocked by plugin "${h.plugin}": ${out.block}` };
        if (out?.args && typeof out.args === 'object') args = out.args;
      } catch (err) {
        console.error(`[plugin:${h.plugin}] toolCall hook failed: ${(err as Error).message}`);
      }
    }
    return { args };
  }

  async onToolResult(e: ToolResultEvent): Promise<unknown> {
    let result = e.result;
    for (const h of this.hooks.toolResult) {
      try { const out = await h.fn({ ...e, result }); if (out && 'result' in out) result = out.result; }
      catch (err) { console.error(`[plugin:${h.plugin}] toolResult hook failed: ${(err as Error).message}`); }
    }
    return result;
  }

  async teardownAll(): Promise<void> {
    for (const p of this.loaded) {
      try { await p.teardown?.(); } catch (err) { console.error(`[plugin:${p.name}] teardown failed: ${(err as Error).message}`); }
    }
  }

  /** What dashboards show: everything except the teardown function. */
  list(): Array<Omit<LoadedPlugin, 'teardown'>> {
    return this.loaded.map(({ teardown: _t, ...rest }) => rest);
  }
}

// A real dynamic import also in the CommonJS build (a bundler would turn import() into require(), which cannot load .mjs)
const dynamicImport = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<Record<string, unknown>>;

/** Loads a plugin module: a path (relative to `baseDir`) or an installed package name. */
export async function loadPluginModule(spec: string, baseDir: string): Promise<SvaraPlugin> {
  let target = spec;
  if (spec.startsWith('.') || spec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(spec)) {
    const resolved = path.resolve(baseDir, spec);
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat) throw new Error(`Plugin file not found: ${spec}`);
    let file = resolved;
    if (stat.isDirectory()) {
      const candidates = ['index.mjs', 'index.js', 'index.cjs'].map((f) => path.join(resolved, f));
      const found = await Promise.all(candidates.map((c) => fs.stat(c).then(() => c).catch(() => null)));
      file = found.find(Boolean) ?? '';
      if (!file) throw new Error(`No index.mjs/index.js in ${spec}`);
    }
    target = new URL(`file://${file.split(path.sep).join('/').replace(/^([A-Za-z]:)/, '/$1')}`).href;
  } else {
    // a package: resolved from the agent's folder, not from SvaraJS's own node_modules
    const { createRequire } = await import('module');
    target = new URL(`file://${createRequire(path.join(baseDir, 'package.json')).resolve(spec)}`).href;
  }
  const mod = await dynamicImport(target);
  const plugin = (mod.default && typeof mod.default === 'object' && 'setup' in (mod.default as object) ? mod.default : mod.plugin ?? (mod.default as Record<string, unknown>)?.default ?? mod.default) as SvaraPlugin | undefined;
  if (!plugin || typeof plugin.setup !== 'function') throw new Error(`${spec} does not export a plugin (export default definePlugin({...})).`);
  return plugin;
}

/** Files of a new plugin, for `svara plugin new <name>`. */
export function pluginScaffold(name: string): Record<string, string> {
  return {
    'index.mjs': `import { definePlugin } from '@yesvara/svara';

/**
 * ${name}: describe what this plugin adds.
 * Turn it on in svara.config.json:
 *   "plugins": [{ "module": "./plugins/${name}", "options": { "greeting": "Hello" } }]
 */
export default definePlugin({
  name: '${name}',
  version: '0.1.0',
  description: 'What this plugin does',

  setup(api) {
    // A tool the agent can call
    api.addTool({
      name: '${name.replace(/-/g, '_')}_hello',
      description: 'Says hello (replace with something useful)',
      parameters: { who: { type: 'string', description: 'Who to greet', required: true } },
      async run({ who }) {
        return { message: \`\${api.options.greeting ?? 'Hello'}, \${who}!\` };
      },
    });

    // Watch or change what happens
    api.on('reply', (e) => {
      api.log('answered', e.sessionId, e.text.length, 'characters');
    });

    // A public HTTP route at /plugins/${name}/ping (check auth yourself for anything private)
    api.route('get', '/ping', (_req, res) => res.json({ ok: true }));
  },
});
`,
    'README.md': `# ${name}\n\nA SvaraJS plugin. See index.mjs.\n\nHooks: message, reply, toolCall, toolResult. Also addTool, addContextProvider, route, dataDir, options.\n`,
  };
}
