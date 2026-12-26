#!/usr/bin/env node
/**
 * SvaraJS CLI
 *
 * Usage:
 *   svara new <name>        Create a new project
 *   svara dev               Start dev server with hot-reload
 *   svara build             Compile TypeScript to JavaScript
 *   svara --version         Show version
 *   svara --help            Show help
 */

import { Command } from 'commander';
import path from 'path';
import fs from 'fs';

// Load package.json (works in both CommonJS and ESM)
const pkgPath = path.resolve(path.dirname(__filename), '../../package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version: string; description: string };

const program = new Command();

program
  .name('svara')
  .description(pkg.description)
  .version(pkg.version, '-v, --version');

// ── svara new <name> ──────────────────────────────────────────────────────────
program
  .command('new <name>')
  .description('Create a new SvaraJS project')
  .option('--provider <provider>', 'LLM provider (openai|anthropic|ollama)', 'openai')
  .option('--channel <channels...>', 'Channels to include', ['web'])
  .option('--no-install', 'Skip npm install')
  .option('--standalone', 'Scaffold a standalone omnichannel assistant (svara.config.json + `svara start`) instead of a library-mode project')
  .action(async (name: string, opts: { provider: string; channel: string[]; install: boolean; standalone?: boolean }) => {
    const { newProject } = await import('./commands/new.js');
    await newProject({
      name,
      provider: opts.provider as 'openai' | 'anthropic' | 'ollama',
      channels: opts.channel,
      installDeps: opts.install,
      standalone: opts.standalone,
    });
  });

// ── svara dev ─────────────────────────────────────────────────────────────────
program
  .command('dev')
  .description('Start development server with hot-reload')
  .option('--entry <file>', 'Entry file', 'src/index.ts')
  .option('--port <port>', 'Override PORT env variable')
  .action(async (opts: { entry: string; port?: string }) => {
    const { devServer } = await import('./commands/dev.js');
    await devServer({
      entry: opts.entry,
      port: opts.port ? parseInt(opts.port, 10) : undefined,
    });
  });

// ── svara build ───────────────────────────────────────────────────────────────
program
  .command('build')
  .description('Compile TypeScript to JavaScript')
  .action(async () => {
    const { execSync } = await import('child_process');
    console.log('🔨 Building...');
    try {
      execSync('npx tsc', { stdio: 'inherit' });
      console.log('✅ Build complete → dist/');
    } catch {
      process.exit(1);
    }
  });

// ── svara start ───────────────────────────────────────────────────────────────
program
  .command('start')
  .description('Run as a standalone omnichannel assistant (agent + tools + channels + dashboard) from svara.config.json')
  .option('--config <path>', 'Path to the runtime config file', 'svara.config.json')
  .option('--port <port>', 'Override the port in the config file')
  .action(async (opts: { config: string; port?: string }) => {
    const { startCommand } = await import('./commands/start.js');
    await startCommand({
      config: opts.config,
      port: opts.port ? parseInt(opts.port, 10) : undefined,
    });
  });

// ── svara user ... ────────────────────────────────────────────────────────────
const userCmd = program.command('user').description('Manage dashboard login accounts (email + password)');
const userAction = (fn: 'userAdd' | 'userPasswd' | 'userRemove') =>
  async (email: string, opts: { config: string; password?: string; force?: boolean }) => {
    const mod = await import('./commands/user.js');
    try { await mod[fn](email, opts); } catch (err) { console.error((err as Error).message); process.exit(1); }
  };
userCmd.command('add <email>').description('Create a login account (prompts for a password)')
  .option('--config <path>', 'Path to the runtime config file', 'svara.config.json')
  .option('--password <password>', 'Set the password non-interactively (visible in shell history - prefer the prompt)')
  .action(userAction('userAdd'));
userCmd.command('passwd <email>').description('Change an account password')
  .option('--config <path>', 'Path to the runtime config file', 'svara.config.json')
  .option('--password <password>', 'Set the password non-interactively (visible in shell history - prefer the prompt)')
  .action(userAction('userPasswd'));
userCmd.command('remove <email>').description('Delete a login account')
  .option('--config <path>', 'Path to the runtime config file', 'svara.config.json')
  .option('--force', 'Allow removing the last account even though that leaves the dashboard open')
  .action(userAction('userRemove'));
userCmd.command('list').description('List login accounts')
  .option('--config <path>', 'Path to the runtime config file', 'svara.config.json')
  .action(async (opts: { config: string }) => {
    const { userList } = await import('./commands/user.js');
    try { await userList(opts); } catch (err) { console.error((err as Error).message); process.exit(1); }
  });

// ── svara plugin ... / svara skills catalog ──────────────────────────────────────
const pluginCmd = program.command('plugin').description('Create and list plugins');
pluginCmd.command('new <name>').description('Scaffold plugins/<name> and add it to svara.config.json')
  .option('--config <path>', 'Path to the runtime config file', 'svara.config.json')
  .action(async (name: string, opts: { config: string }) => {
    const { PLUGIN_NAME, pluginScaffold } = await import('../plugins/index.js');
    if (!PLUGIN_NAME.test(name)) { console.error('Use lowercase letters, digits and dashes for the name.'); process.exit(1); }
    const base = path.dirname(path.resolve(opts.config));
    const dir = path.join(base, 'plugins', name);
    if (fs.existsSync(dir)) { console.error(`${dir} already exists.`); process.exit(1); }
    fs.mkdirSync(dir, { recursive: true });
    for (const [file, content] of Object.entries(pluginScaffold(name))) fs.writeFileSync(path.join(dir, file), content);
    if (fs.existsSync(opts.config)) {
      const cfg = JSON.parse(fs.readFileSync(opts.config, 'utf-8'));
      cfg.plugins = [...(Array.isArray(cfg.plugins) ? cfg.plugins : []), { module: `./plugins/${name}`, enabled: true, options: {} }];
      fs.writeFileSync(opts.config, `${JSON.stringify(cfg, null, 2)}\n`);
      console.log(`Created plugins/${name} and added it to ${opts.config}. Restart the agent to load it.`);
    } else {
      console.log(`Created plugins/${name}. Add { "module": "./plugins/${name}" } to "plugins" in your svara.config.json.`);
    }
  });
pluginCmd.command('list').description('Show the plugins in svara.config.json')
  .option('--config <path>', 'Path to the runtime config file', 'svara.config.json')
  .action((opts: { config: string }) => {
    const cfg = fs.existsSync(opts.config) ? JSON.parse(fs.readFileSync(opts.config, 'utf-8')) : {};
    const list = Array.isArray(cfg.plugins) ? cfg.plugins : [];
    if (!list.length) { console.log('No plugins. Create one with: svara plugin new <name>'); return; }
    for (const p of list) console.log(`${p.enabled === false ? 'off' : 'on '}  ${p.module}`);
  });

program.command('skills:catalog').description('List the ready-made skills that ship with SvaraJS')
  .action(async () => {
    const { listCatalog } = await import('../skills/catalog.js');
    for (const s of await listCatalog()) console.log(`${s.id.padEnd(22)} ${s.category.padEnd(14)} ${s.description}`);
  });

// ── svara db:* commands ────────────────────────────────────────────────────────

// svara db:list-chunks
program
  .command('db:list-chunks')
  .description('List all chunks in vector store')
  .option('--agent <name>', 'Filter by agent name')
  .action(async (opts: { agent?: string }) => {
    const { listChunks } = await import('./commands/db.js');
    await listChunks(opts);
  });

// svara db:search
program
  .command('db:search <query>')
  .description('Search chunks by content')
  .option('--agent <name>', 'Filter by agent name')
  .option('--limit <num>', 'Number of results', '5')
  .action(async (query: string, opts: { agent?: string; limit: string }) => {
    const { searchChunks } = await import('./commands/db.js');
    await searchChunks(query, {
      agent: opts.agent,
      limit: parseInt(opts.limit, 10),
    });
  });

// svara db:stats
program
  .command('db:stats')
  .description('Show database statistics')
  .option('--agent <name>', 'Filter by agent name')
  .action(async (opts: { agent?: string }) => {
    const { dbStats } = await import('./commands/db.js');
    await dbStats(opts);
  });

// svara db:users
program
  .command('db:users')
  .description('List all users in the database')
  .action(async () => {
    const { listUsers } = await import('./commands/db.js');
    await listUsers();
  });

// svara db:sessions
program
  .command('db:sessions')
  .description('List all sessions in the database')
  .option('--user <email>', 'Filter by user email')
  .action(async (opts: { user?: string }) => {
    const { listSessions } = await import('./commands/db.js');
    await listSessions(opts);
  });

// svara db:clear-chunks
program
  .command('db:clear-chunks <agent>')
  .description('Delete all chunks for an agent (requires --yes confirmation)')
  .option('--yes', 'Confirm deletion')
  .action(async (agent: string, opts: { yes?: boolean }) => {
    const { clearChunksConfirmed, clearChunks } = await import('./commands/db.js');
    if (opts.yes) {
      await clearChunksConfirmed(agent);
    } else {
      await clearChunks(agent);
    }
  });

// Commands that open the SQLite database must run on the same Node the native module was built for. When the
// dashboard installed a private Node.js for this agent (see runtime/nodeRuntime.ts), hand over to it here too -
// otherwise `svara db:*` on the old system Node would crash on the rebuilt module.
async function main(): Promise<void> {
  const sub = process.argv[2] ?? '';
  if (sub.startsWith('db:')) {
    const { shouldReexec, privateNodeWorks, runUnder } = await import('../runtime/nodeRuntime.js');
    const candidate = shouldReexec({ configDir: process.cwd() });
    if (candidate && (await privateNodeWorks(candidate))) process.exit(await runUnder(candidate));
  }
  program.parse(process.argv);

  // Show help if no command given
  if (!process.argv.slice(2).length) {
    program.outputHelp();
  }
}

void main();
