# Changelog

## 1.4.0 (unreleased)

### Added
- **Skill catalog.** 16 ready-made business skills ship with the package (`catalog/skills`): daily briefing, lead
  follow-up, customer replies, invoices (PDF, Rupiah, PPN), sales report, expense tracker, meeting minutes, weekly report,
  content calendar, marketplace listings, competitor research, presentations, promo videos, voice-note replies, desktop
  tasks, email triage. Install from the Skills page, `POST /api/skills/catalog/:id/install`, or let the agent do it with the
  `skill_catalog` tool. Installed copies are marked trust `official`. `svara skills:catalog` lists them.
- **Computer use.** `tools.computer` adds a `computer` tool (screenshot, click, double/right click, move, drag, type, key,
  scroll, wait, open). Every action returns a screenshot the model sees. Backends: a virtual desktop in the agent's
  sandbox container (Xvfb, xdotool, ImageMagick, Chromium), the local X display on Linux, or the real screen on macOS
  (screencapture + cliclick).
- **Tools can show the model pictures** (`withImages()`): the agent passes them to vision models after the tool results and
  keeps only the newest screenshot when it trims old results. `browser_screenshot` now uses this.
- **Voice.** Voice notes in Telegram, WhatsApp and the dashboard chat (microphone button) are transcribed; answers can also
  go out as voice notes (`voice.reply`: auto / always / never). New tools `transcribe_audio` and `text_to_speech`, a
  "Listen" button on answers, and Settings > Voice & video. Uses OpenAI-shaped `/audio/transcriptions` and `/audio/speech`
  on the chat connection unless `media.baseURL` is set.
- **Video.** `video_generate` / `video_check` make clips from a prompt and optional start/end pictures through a
  `/videos` endpoint (OpenRouter shape), off unless `media.video.enabled`. `video_edit` (ffmpeg) trims, joins, adds music or
  a voice-over, burns subtitles, adds captions, reframes to 16:9 / 9:16 / 1:1 / 4:5, changes speed, extracts audio, makes
  slideshows and thumbnails.
- **Plugin SDK.** `definePlugin({ name, setup(api) })` with `addTool`, `addContextProvider`, hooks (`message`, `reply`,
  `toolCall` with block/rewrite, `toolResult`), public routes at `/plugins/<name>/...`, `options` and a `dataDir`.
  `agent.use(plugin)` in code, `plugins` in svara.config.json, `svara plugin new <name>`, and a Plugins page.

### Changed
- Array tool parameters now send `items: { type: 'string' }` (some providers reject arrays without it).
- The ESM build gets `__dirname` shims (`--shims`), so bundled files (the catalog) are found from `import` too.

## 1.3.0

### Added
- **Dashboard login.** Email + password sign-in (scrypt hashes, signed HttpOnly session cookie, rate limiting, CSRF origin
  check). The legacy `dashboard.token` keeps working.
- **First-time setup from the browser.** Create the first account in the dashboard: directly during a 60 minute window after
  boot, or with a one-time code sent to the linked Telegram owner / written to the server log. No SSH needed.
- **Account page** (change password, add and remove people) and the **`svara user add|passwd|remove|list`** CLI.
- **Managed sibling agents.** The Agents page now creates agents that run as supervised child processes of the main
  runtime: started on creation, restored after restarts, restarted on crash, opened under `/a/<name>/` behind the same
  login, loopback-only with a per-start token. Start / Stop / Restart / Log / Delete, up to 5 per runtime
  (`SVARA_MAX_SIBLINGS`).
- New agents can reuse the main agent's AI connection or take their own provider, base URL and API key (encrypted).
- Agent-first sidebar (avatar, name, status).
- `SVARA_HOST` environment variable to bind the server to a specific interface.

- **Multiple chat models with a default.** Settings > AI Provider now keeps a list of saved models (name, model,
  provider, base URL, API key, vision override) next to each other, with Add / Edit / Delete, a one-click **Test** (a tiny
  request through that connection, so a wrong key or model name shows up now) and **Make default**. The default is applied
  to the running agent immediately, in every channel, with no restart (`agent.useModel()`). Keys are stored encrypted and
  never sent back to the browser. A config written before this keeps working and is shown as one "Default" model, migrated
  the first time something is changed. New config keys: `llmProfiles`, `defaultLlm`; endpoints under `/api/llm`.
- **Attachments in the dashboard Chat.** Attach images and files with the paperclip, drag and drop them, or paste an image
  from the clipboard (up to 5 files, 20 MB each, 24 MB per message). Files are saved under `uploads/web/<chat>/`, the agent
  is told where they are, and images are also shown to the model when it can read them. The page shows previews before
  sending, chips in the conversation and in history, and warns when the model cannot see images. `POST /api/chat` and
  `/api/chat/stream` accept multipart (`message`, `sessionId`, `files`) as well as JSON; `GET /api/chat/capabilities`
  reports the limits and vision support.
- **Photos and documents over Telegram.** The bot used to drop every message without text (photos, files) in silence.
  It now downloads them (up to Telegram's 20 MB bot limit) into `uploads/telegram/<chat>/`, uses the caption as the
  message, and tells the agent where the file is so its tools can read it. Images are also shown to the model directly
  when it can see them (`llm.vision`, automatic for GPT-4o, Claude, Gemini and other known vision models; override in
  Settings > AI Provider). Voice, video, stickers and other media get a short "I can't read that yet" reply instead of silence.
- `dbPath` agent option (default `./data/<name>.db`; `':memory:'` for throwaway agents and tests).
- **Main agent as orchestrator.** `list_agents` and `ask_agent` let the main agent delegate to its sibling agents and
  combine their replies. Per-agent on/off switch, timeouts, rate and concurrency limits, replies treated as data, a
  "Team activity" list on the Agents page, and no calls from siblings or delegated sub-agents (no chaining).
- **Node.js 20 from the dashboard.** Settings > Capabilities can install a private Node.js 20 for the agent (downloaded from
  nodejs.org and checked against its published SHA-256, kept in `.svara/node`, no root, nothing else on the server changes),
  rebuild the native modules for it (with a database smoke test and automatic rollback), and `svara start` then runs on it
  after a restart. If the private Node cannot run the installed native modules it is not used and the agent stays up.
- "Restart runtime" now exits with a restart code when something already supervises the process (systemd, pm2, the Node
  wrapper, or the parent of a sibling agent) instead of spawning a competing copy.

### Fixed
- **Chat lost the question and the reply being written when you left the page.** The conversation state lived in the
  page component, and the server saved a turn only when it finished. The state now lives in `lib/chat.js` (the reply keeps
  streaming while another page is open, drafts are kept), and the server reports the turn still running (`pending` in
  `GET /api/chat/sessions/:id/messages`, `pending: true` in the session list) so it also survives a reload or a second
  tab. The session list shows "working..." for chats that are still being answered.
- `crypto is not defined` on Node 18 (chat, web channel, approvals, delegation, cron). A test now fails if a source file
  uses `crypto.*` without importing it.
- **Server crash on Node 18 when opening Settings > Capabilities.** The page checked for Playwright by importing it, and on Node < 20 Playwright calls `process.exit(1)`, taking the whole runtime down (a 502, then a crash loop). Playwright is now never imported on an unsupported Node: the browser tool reports a clear "needs Node.js 20" message, and Capabilities shows it instead of an install button.
- The dashboard works behind a path prefix (relative asset base, API calls resolve against the page path).

### Security
- `GET /api/config` no longer returns dashboard password hashes; the shared token is shown as `[set]`.
- Saving the API settings form can no longer drop or expose dashboard accounts.
