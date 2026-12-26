/**
 * @module runtime/standalone
 * SvaraJS - standalone runtime ("svara start")
 *
 * Boots a full personal-assistant deployment from `svara.config.json`:
 * agent + whichever built-in tools are enabled + skills + learning memory +
 * cron + every configured messaging channel + the dashboard - as opposed to
 * library mode, where a developer wires `SvaraAgent`/`SvaraApp` by hand and
 * embeds `.handler()` in their own server.
 *
 * CLI-internal - invoked by src/cli/commands/start.ts.
 */

import { spawn } from 'child_process';
import { SvaraAgent } from '../core/agent.js';
import { SvaraApp } from '../app/index.js';
import { createTerminalTool } from '../tools/builtin/terminal.js';
import { createFilesystemTools } from '../tools/builtin/filesystem.js';
import { createSendFileTool } from '../tools/builtin/sendFile.js';
import { createWebTools } from '../tools/builtin/web.js';
import { createBrowserTools, closeBrowser } from '../tools/builtin/browser.js';
import { createDelegateTools } from '../delegation/delegate.js';
import { CronScheduler } from '../cron/scheduler.js';
import { createCronTool } from '../cron/tools.js';
import { ApprovalQueue } from '../security/approvalQueue.js';
import { agentLlmOptions, loadRuntimeConfig, readRawConfig, saveRuntimeConfig, type SvaraRuntimeConfig } from './config.js';
import { mountDashboard } from '../dashboard/serve.js';
import { SiblingSupervisor, resolveCliEntry } from '../dashboard/supervisor.js';
import { RESTART_EXIT_CODE } from './nodeRuntime.js';
import { createOrchestrationTools } from '../dashboard/orchestration.js';
import path from 'path';
import { McpManager } from '../mcp/manager.js';
import { SVARAMIND_SERVER_ID, refreshSvaramindConfig } from '../integrations/svaramind.js';
import { createSvaramindSaveFileTool } from '../integrations/svaramindFiles.js';
import { createSvaramindContextProvider } from '../integrations/svaramindContext.js';
import { needsRefresh, refreshOAuthConfig } from '../mcp/oauth.js';
import { createEmailTools } from '../tools/builtin/email.js';
import { createComputerTool } from '../tools/builtin/computer.js';
import { createVoiceTools, createVideoTools } from '../media/tools.js';
import { createSkillCatalogTool } from '../skills/catalog.js';
import { loadPluginModule } from '../plugins/index.js';
import type { McpServerConfig } from '../mcp/types.js';

export interface StandaloneRuntime {
  agent: SvaraAgent;
  app: SvaraApp;
  scheduler: CronScheduler;
  mcpManager: McpManager;
  config: SvaraRuntimeConfig;
  shutdown: () => Promise<void>;
  restart: () => void;
}

function toolOpts(cfg: unknown): Record<string, unknown> {
  return typeof cfg === 'object' && cfg !== null ? cfg as Record<string, unknown> : {};
}

export async function startStandaloneRuntime(
  configPath = 'svara.config.json',
  overrides: Partial<SvaraRuntimeConfig> = {}
): Promise<StandaloneRuntime> {
  const config = { ...(await loadRuntimeConfig(configPath)), ...overrides };
  const approvalQueue = new ApprovalQueue();
  const pluginLoadErrors: Array<{ module: string; error: string }> = [];

  const agent = new SvaraAgent({
    name: config.name,
    model: config.model,
    systemPrompt: config.systemPrompt,
    auxiliaryModel: config.auxiliaryModel,
    contextWindow: config.contextWindow,
    maxIterations: config.maxIterations,
    maxRunMs: config.maxRunMs,
    knowledge: config.knowledge,
    llm: agentLlmOptions(config.llm),
    embeddings: config.embeddings,
    skillsDir: config.skillsDir,
    skillsGuard: config.skillsGuardAgentCreated ? {
      onDangerousContent: (skillId, findings) =>
        approvalQueue.request(`skill:${skillId}`, findings.map((f) => f.description).join('; ')),
    } : undefined,
    learningMemory: config.learningMemory,
    backgroundReview: config.backgroundReview,
    hostPrompt: config.hostPrompt,
    timezone: config.timezone,
    media: config.media,
    voice: config.voice,
  });

  if (config.tools.terminal) {
    agent.addTool(createTerminalTool({
      ...toolOpts(config.tools.terminal),
      approval: { onApprovalNeeded: (command, reason) => approvalQueue.request(command, reason) },
    }));
  }
  if (config.tools.filesystem) {
    const filesystemOpts = toolOpts(config.tools.filesystem);
    createFilesystemTools(filesystemOpts).forEach((t) => agent.addTool(t));
    // Shares filesystem's rootDir - a file written there can be attached to
    // a reply and delivered to the user, in any channel, without which it'd
    // just sit invisibly on the server's disk.
    const { rootDir, backend, dockerContainer } = filesystemOpts as { rootDir?: string; backend?: 'local' | 'docker'; dockerContainer?: string };
    agent.addTool(createSendFileTool({ rootDir, backend, dockerContainer }));
  }
  if (config.tools.web) {
    createWebTools(toolOpts(config.tools.web)).forEach((t) => agent.addTool(t));
  }
  if (config.tools.email?.address && config.tools.email.password) {
    const fs = config.tools.filesystem ? toolOpts(config.tools.filesystem) as { rootDir?: string; backend?: 'local' | 'docker'; dockerContainer?: string } : undefined;
    createEmailTools(config.tools.email, fs ? { rootDir: fs.rootDir, backend: fs.backend, dockerContainer: fs.dockerContainer } : undefined).forEach((t) => agent.addTool(t));
  }
  if (config.tools.browser) {
    createBrowserTools(toolOpts(config.tools.browser)).forEach((t) => agent.addTool(t));
  }

  if (config.tools.computer) {
    const c = toolOpts(config.tools.computer) as { backend?: 'local' | 'docker'; dockerContainer?: string };
    const sandbox = (toolOpts(config.tools.terminal) as { backend?: string; dockerContainer?: string });
    // A sandboxed agent's desktop lives in the same container as its terminal
    const dockerContainer = c.dockerContainer ?? (sandbox.backend === 'docker' ? sandbox.dockerContainer : undefined);
    try {
      agent.addTool(createComputerTool({ ...c, backend: c.backend ?? (dockerContainer ? 'docker' : 'local'), dockerContainer }));
    } catch (err) {
      console.warn(`[@yesvara/svara] computer use is off: ${(err as Error).message}`);
    }
  }

  // Voice and video: where the agent's files are decides where recordings are read and clips are saved/edited
  {
    const fsOpts = toolOpts(config.tools.filesystem) as { rootDir?: string; backend?: 'local' | 'docker'; dockerContainer?: string };
    const place = config.tools.filesystem
      ? { backend: fsOpts.backend ?? 'local', dockerContainer: fsOpts.dockerContainer, rootDir: fsOpts.rootDir ?? (fsOpts.backend === 'docker' ? '/workspace' : undefined) }
      : undefined;
    const media = agent.media;
    if (media.configured) {
      createVoiceTools({ media, place }).forEach((t) => agent.addTool(t));
    }
    createVideoTools({ media, place }).forEach((t) => agent.addTool(t));
  }

  const skillRegistry = agent.getSkillRegistry();
  if (skillRegistry) agent.addTool(createSkillCatalogTool(skillRegistry));

  // Delegation is always available - the child inherits whatever tools were just wired above.
  createDelegateTools(agent).forEach((t) => agent.addTool(t));

  // Always create the scheduler, even with zero jobs configured - otherwise
  // a fresh project can never add its first cron job from the dashboard
  // (the dashboard's "New job" form only appears when a scheduler exists).
  const scheduler = new CronScheduler({
    agent,
    timezone: agent.timezone,
    // Jobs the agent creates from a chat must survive a restart just like the ones added in the dashboard
    onChange: async (jobs) => {
      const current = await readRawConfig(configPath);
      await saveRuntimeConfig(configPath, {
        ...current,
        cron: jobs.map((j) => ({ id: j.id, schedule: j.expression, prompt: j.prompt, name: j.name, skills: j.skills, deliverTo: j.deliverTo, paused: j.paused })),
      });
    },
    onResult: async (job, response) => {
      console.log(`[@yesvara/svara] cron:${job.id} -> ${response}`);
      if (!job.deliverTo) return;
      // The web chat has no push connection: the result is added to that chat's history instead
      if (job.deliverTo.channel === 'web') {
        await agent.appendAssistantMessage(job.deliverTo.target, response, { scheduledTask: job.name || job.id });
        return;
      }
      const channel = agent.getChannel(job.deliverTo.channel);
      if (!channel) {
        console.warn(`[@yesvara/svara] cron:${job.id} wants delivery via "${job.deliverTo.channel}", but that channel isn't connected.`);
        return;
      }
      try {
        await channel.send(job.deliverTo.target, response);
      } catch (err) {
        console.error(`[@yesvara/svara] cron:${job.id} delivery to ${job.deliverTo.channel} failed: ${(err as Error).message}`);
      }
    },
    onError: (job, error) => console.error(`[@yesvara/svara] cron:${job.id} failed: ${error.message}`),
  });
  agent.addTool(createCronTool(scheduler));
  for (const job of config.cron) {
    try {
      scheduler.load(job.schedule, job.prompt, job.id, { name: job.name, skills: job.skills, deliverTo: job.deliverTo, paused: job.paused });
    } catch (err) {
      console.error(`[@yesvara/svara] skipping saved scheduled task ${job.id}: ${(err as Error).message}`);
    }
  }

  // Connect each configured MCP server best-effort - one unreachable server
  // (a stale stdio command, a down remote endpoint) shouldn't block the rest
  // of the agent from starting, same reasoning as knowledge-base init below.
  const mcpManager = new McpManager(agent);
  if (config.svaramindContext?.enabled !== false) {
    agent.addContextProvider(createSvaramindContextProvider(mcpManager, { workspaces: config.svaramindContext?.workspaces }));
  }
  if (config.tools.filesystem) {
    const { rootDir, backend, dockerContainer } = toolOpts(config.tools.filesystem) as { rootDir?: string; backend?: 'local' | 'docker'; dockerContainer?: string };
    agent.addTool(createSvaramindSaveFileTool(mcpManager, { rootDir, backend, dockerContainer }));
  }
  for (const server of config.mcpServers) {
    try {
      let toConnect = server;
      // The access token baked into transport.headers by an OAuth flow
      // (Svaramind) is short-lived - mint a fresh one before connecting if
      // the current one is expired (or close to it). refreshSvaramindConfig
      // returns the exact same object when it skips the refresh, so this
      // only persists (and only touches the rotated refresh token at all)
      // when a refresh actually happened - restarting twice in a row no
      // longer burns through refresh tokens for no reason.
      if (server.id === SVARAMIND_SERVER_ID && server.oauth) {
        toConnect = await refreshSvaramindConfig(server);
        // The refresh token just got rotated server-side (the old one is now
        // revoked) - persist the new pair immediately, or the *next* restart
        // would try to refresh with an already-used token and fail outright.
        if (toConnect !== server && configPath) {
          const current = await readRawConfig(configPath);
          const servers = Array.isArray(current.mcpServers)
            ? (current.mcpServers as Array<{ id?: string }>).filter((s) => s.id !== SVARAMIND_SERVER_ID)
            : [];
          servers.push(toConnect);
          await saveRuntimeConfig(configPath, { ...current, mcpServers: servers });
        }
      }
      if (server.oauth?.standard) toConnect = await renewOAuthServer(server);
      await mcpManager.connect(toConnect);
    } catch (err) {
      console.warn(`[@yesvara/svara] MCP server "${server.name}" failed to connect: ${(err as Error).message}`);
    }
  }

  // Apps signed in with OAuth (Notion, Linear, ...) hand out tokens that last about an hour: renew them while running,
  // not only at boot, and keep the rotated refresh token
  async function renewOAuthServer(server: McpServerConfig, skewMs?: number): Promise<McpServerConfig> {
    const renewed = await refreshOAuthConfig(server, skewMs);
    if (renewed !== server) {
      const current = await readRawConfig(configPath);
      const servers = Array.isArray(current.mcpServers) ? (current.mcpServers as Array<{ id?: string }>).map((s) => (s.id === server.id ? renewed : s)) : [renewed];
      await saveRuntimeConfig(configPath, { ...current, mcpServers: servers });
    }
    return renewed;
  }
  const oauthTimer = setInterval(async () => {
    try {
      const current = await loadRuntimeConfig(configPath);
      for (const server of current.mcpServers) {
        if (!server.oauth?.standard || !needsRefresh(server, 10 * 60 * 1000)) continue;
        try {
          const renewed = await renewOAuthServer(server, 10 * 60 * 1000);
          if (mcpManager.isConnected(server.id)) await mcpManager.disconnect(server.id);
          await mcpManager.connect(renewed);
        } catch (err) {
          console.warn(`[@yesvara/svara] renewing the sign-in of "${server.name}" failed: ${(err as Error).message}`);
        }
      }
    } catch { /* config unreadable this time; try again on the next tick */ }
  }, 5 * 60 * 1000);
  oauthTimer.unref?.();

  // Plugins come last among the tools, so their hooks also see the built-in ones
  const configDir = path.dirname(path.resolve(configPath));
  for (const entry of config.plugins) {
    if (entry.enabled === false) continue;
    try {
      const plugin = await loadPluginModule(entry.module, configDir);
      await agent.use(plugin, entry.options ?? {}, entry.module);
    } catch (err) {
      console.error(`[@yesvara/svara] plugin ${entry.module} could not be loaded: ${(err as Error).message}`);
      pluginLoadErrors.push({ module: entry.module, error: (err as Error).message });
    }
  }

  const app = new SvaraApp({ cors: true });
  for (const r of agent.getPluginRoutes()) {
    app.getExpressApp()[r.method](`/plugins/${r.plugin}${r.path}`, r.handler);
  }

  // Scoped to just this route, not SvaraApp's global apiKey option - that
  // would also lock out /health and clash with the dashboard's own,
  // separate bearer-token check on /api/* mounted on this same Express app
  // below.
  if (config.apiKey) {
    const expressApp = app.getExpressApp();
    expressApp.post('/chat', (req, res, next) => {
      // X-Svara-Chat-Key: the same key, when a hosting proxy in front of this runtime needs Authorization for itself
      const header = req.headers['x-svara-chat-key'] ?? req.headers.authorization;
      const provided = (Array.isArray(header) ? header[0] : header)?.replace('Bearer ', '');
      if (provided !== config.apiKey) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      next();
    });
  }
  app.route('/chat', agent.handler());

  // WhatsApp/Slack mount their webhook routes onto a 'web' channel's Express
  // app rather than opening their own server - point them at the SvaraApp
  // instance that's about to `listen()` below.
  agent.attachWebApp(app.getExpressApp());

  if (config.channels.telegram) {
    agent.connectChannel('telegram', {
      token: config.channels.telegram.token ?? process.env.TELEGRAM_BOT_TOKEN,
      allowedUserIds: config.channels.telegram.allowedUserIds,
      downloadDir: path.join(path.dirname(path.resolve(configPath)), 'uploads', 'telegram'),
    });
  }
  if (config.channels.whatsapp) {
    agent.connectChannel('whatsapp', {
      token: config.channels.whatsapp.token ?? process.env.WA_ACCESS_TOKEN,
      phoneId: config.channels.whatsapp.phoneId ?? process.env.WA_PHONE_ID,
      verifyToken: config.channels.whatsapp.verifyToken ?? process.env.WA_VERIFY_TOKEN,
    });
  }
  if (config.channels.slack) {
    agent.connectChannel('slack', {
      botToken: config.channels.slack.botToken ?? process.env.SLACK_BOT_TOKEN,
      signingSecret: config.channels.slack.signingSecret ?? process.env.SLACK_SIGNING_SECRET,
    });
  }
  if (config.channels.discord) {
    agent.connectChannel('discord', {
      botToken: config.channels.discord.botToken ?? process.env.DISCORD_BOT_TOKEN,
    });
  }

  // A managed sibling is started by a parent runtime: it only answers to the parent's proxy
  // (token + loopback) and goes away with it. A normal runtime supervises its own siblings.
  const embeddedToken = process.env.SVARA_EMBEDDED_TOKEN || undefined;
  const cliEntry = resolveCliEntry();
  const supervisor = !embeddedToken && cliEntry && config.dashboard
    ? new SiblingSupervisor({ cliEntry, stateDir: path.join(path.dirname(path.resolve(configPath)), '.svara') })
    : undefined;

  // The main agent can coordinate its sibling agents (list_agents / ask_agent). Siblings themselves get no such tools.
  if (supervisor) {
    createOrchestrationTools({ supervisor, configDir: path.dirname(path.resolve(configPath)), callerName: config.name })
      .forEach((t) => agent.addTool(t));
  }

  const shutdown = async (): Promise<void> => {
    await supervisor?.stopAll();
    scheduler?.stopAll();
    clearInterval(oauthTimer);
    await mcpManager.disconnectAll();
    await closeBrowser();
    await agent.stop();
    await app.stop();
  };

  // Respawns the exact same process invocation, then exits - used by the
  // dashboard's "Restart runtime" button after a settings change. Shuts
  // down first (releasing the port) before spawning the replacement, so the
  // new process doesn't race the old one for the port; `detached` + `unref`
  // let the child outlive this process regardless of how it exits.
  const restart = (): void => {
    console.log('[@yesvara/svara] Restarting...');
    void shutdown().then(() => {
      // Something already supervises this process (systemd, pm2, the `svara start` Node wrapper, or the parent
      // runtime for a sibling agent): just exit with a restart-worthy code and let it bring us back. Spawning our
      // own detached copy here would race the supervisor's copy for the port.
      if (process.env.INVOCATION_ID || process.env.pm_id || process.env.SVARA_REEXEC || process.env.SVARA_EMBEDDED_TOKEN) {
        process.exit(RESTART_EXIT_CODE);
      }
      const child = spawn(process.argv[0], process.argv.slice(1), {
        detached: true,
        stdio: 'inherit',
        cwd: process.cwd(),
        env: process.env,
      });
      child.unref();
      process.exit(0);
    });
  };

  if (config.dashboard) {
    const dashboardOpts = typeof config.dashboard === 'object' ? config.dashboard : {};
    mountDashboard(app, {
      agent,
      scheduler,
      approvalQueue,
      mcpManager,
      restart,
      token: dashboardOpts.token,
      users: dashboardOpts.users,
      supervisor,
      embeddedToken,
      configPath,
      pluginLoadErrors,
    });
  }

  await agent.start();
  await app.listen(config.port);

  console.log(`[@yesvara/svara] ${config.name} is running as a standalone assistant.`);

  if (supervisor) {
    // Bring back the sibling agents that were running before this runtime (or the server) restarted.
    void (async () => {
      const { readSiblingConfigs } = await import('../dashboard/agents.js');
      const wanted = new Set(supervisor.readDesired());
      for (const sib of await readSiblingConfigs(path.dirname(path.resolve(configPath)))) {
        if (!wanted.has(sib.name) || sib.port === null) continue;
        try { await supervisor.start(sib.name, sib.dir, sib.port, { persist: false }); }
        catch (err) { console.error(`[@yesvara/svara] Could not restart sibling "${sib.name}": ${(err as Error).message}`); }
      }
    })();
  }

  // A managed sibling must not outlive its parent (e.g. after a crash or kill -9).
  const parentPid = Number(process.env.SVARA_PARENT_PID);
  if (embeddedToken && Number.isInteger(parentPid) && parentPid > 1) {
    setInterval(() => {
      try { process.kill(parentPid, 0); } catch { void shutdown().then(() => process.exit(0)); }
    }, 5000).unref();
  }
  if (config.dashboard) {
    console.log(`[@yesvara/svara] Dashboard: http://localhost:${config.port}/dashboard`);
  }

  // systemd stops a whole cgroup by sending SIGTERM to every process in it - and the Node wrapper forwards the signal
  // too - so the same signal can arrive twice. The second one must not kill the process mid-shutdown.
  let shuttingDown = false;
  const onStopSignal = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdown().then(() => process.exit(0));
  };
  process.on('SIGINT', onStopSignal);
  process.on('SIGTERM', onStopSignal);

  return { agent, app, scheduler, mcpManager, config, shutdown, restart };
}
