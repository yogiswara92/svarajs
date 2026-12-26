<script>
  import { onMount, afterUpdate } from 'svelte';
  import { marked } from 'marked';
  import DOMPurify from 'dompurify';
  import { api, ApiError, withBase } from '../lib/api';
  import Icon from '../components/Icon.svelte';
  import { chat, draft, loadSessions, selectSession, newSession as startNewChat, forgetThread, sendMessage } from '../lib/chat';

  marked.setOptions({ gfm: true, breaks: true }); // gfm: tables/strikethrough; breaks: a single newline is <br>, matching how the agent actually writes replies

  const TOOL_ICONS = {
    terminal_exec: 'terminal',
    file_read: 'folder',
    file_write: 'folder',
    list_files: 'folder',
    web_fetch: 'globe',
    web_search: 'globe',
    browser_navigate: 'camera',
    browser_click: 'camera',
    browser_get_text: 'camera',
    browser_screenshot: 'camera',
    memory: 'brain',
    session_search: 'database',
    cronjob: 'clock',
    skill_install: 'grid',
    delegate_task: 'send',
  };
  function iconFor(toolName) {
    if (TOOL_ICONS[toolName]) return TOOL_ICONS[toolName];
    if (toolName.startsWith('skill')) return 'book';
    return 'wrench';
  }

  // Conversation state lives in lib/chat.js so it survives leaving this page: a reply that is still being written
  // keeps arriving while another page is open, and is shown again when you come back (or after a reload).
  $: sessionId = $chat.sessionId;
  $: thread = $chat.threads[sessionId] || { messages: [], sending: false, error: '', loading: false };
  $: messages = thread.messages;
  $: sending = thread.sending;
  $: loadingHistory = thread.loading;
  $: sessions = $chat.sessions;
  $: sessionsLoading = $chat.sessionsLoading;
  $: sessionsError = $chat.sessionsError;
  $: runningIds = new Set(Object.entries($chat.threads).filter(([, t]) => t.sending).map(([id]) => id));

  // The draft (typed text and queued files) is kept too, so a half-written message is not lost when you navigate away.
  let input = draft.input;
  let sendError = '';
  let scrollEl;
  $: draft.input = input;

  // Attachments queued for the next message (images/files). Previews of images use object URLs.
  let attached = draft.attached;
  $: draft.attached = attached;
  let capabilities = { vision: false, maxFiles: 5, maxFileMB: 20, maxTotalMB: 24 };
  let fileInput;
  let dragDepth = 0;
  $: dragging = dragDepth > 0;

  async function loadCapabilities() {
    try { capabilities = await api.get('/api/chat/capabilities'); } catch { /* defaults are fine */ }
    try { voiceStatus = await api.get('/api/voice'); } catch { voiceStatus = null; }
  }

  // ── Voice: record a message with the microphone, listen to an answer ──
  let voiceStatus = null;
  let recorder = null;
  let recording = false;
  let recordSeconds = 0;
  let recordTimer = null;
  let speakingIndex = -1;
  let player = null;

  async function toggleRecording() {
    if (recording) { recorder?.stop(); return; }
    sendError = '';
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      sendError = 'The microphone is blocked. Allow it for this page in the browser settings.';
      return;
    }
    const type = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
    const chunks = [];
    recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      clearInterval(recordTimer);
      recording = false;
      const mime = (recorder.mimeType || 'audio/webm').split(';')[0];
      const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm';
      const blob = new Blob(chunks, { type: mime });
      if (blob.size < 1200) { sendError = 'That recording was too short.'; return; }
      // a "voice-" name tells the server to turn it into words before the agent reads it
      const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: mime });
      const text = input.trim();
      input = '';
      const result = await sendMessage({ text, files: [{ id: crypto.randomUUID(), file, url: null }] });
      if (!result.ok) input = text;
    };
    recorder.start();
    recording = true;
    recordSeconds = 0;
    recordTimer = setInterval(() => { recordSeconds += 1; if (recordSeconds >= 300) recorder?.stop(); }, 1000);
  }

  async function listen(index, text) {
    if (player) { player.pause(); player = null; }
    if (speakingIndex === index) { speakingIndex = -1; return; }
    speakingIndex = index;
    try {
      const blob = await api.blob('/api/voice/speak', { text });
      player = new Audio(URL.createObjectURL(blob));
      player.onended = () => { speakingIndex = -1; };
      await player.play();
    } catch (e) {
      speakingIndex = -1;
      sendError = e?.message || 'Could not read this aloud.';
    }
  }

  function addFiles(list) {
    const incoming = Array.from(list || []);
    if (!incoming.length) return;
    sendError = '';
    for (const file of incoming) {
      if (attached.length >= capabilities.maxFiles) { sendError = `You can attach up to ${capabilities.maxFiles} files.`; break; }
      if (file.size > capabilities.maxFileMB * 1024 * 1024) { sendError = `"${file.name}" is larger than ${capabilities.maxFileMB} MB.`; continue; }
      if (attached.reduce((n, a) => n + a.file.size, 0) + file.size > capabilities.maxTotalMB * 1024 * 1024) { sendError = `Attachments can add up to ${capabilities.maxTotalMB} MB per message.`; break; }
      attached = [...attached, {
        id: crypto.randomUUID(),
        file,
        url: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
      }];
    }
  }

  function removeAttached(id) {
    const item = attached.find((a) => a.id === id);
    if (item?.url) URL.revokeObjectURL(item.url);
    attached = attached.filter((a) => a.id !== id);
  }

  function onPaste(e) {
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length) { e.preventDefault(); addFiles(files); }
  }

  function onDrop(e) {
    dragDepth = 0;
    addFiles(e.dataTransfer?.files);
  }

  $: needsVisionNote = attached.some((a) => a.file.type.startsWith('image/')) && !capabilities.vision;

  let deletingSessionId = null;
  let sessionSidebarOpen = false;

  // Agent replies are markdown (tables, bold, code, lists, links) - render it
  // properly instead of dumping raw ** and | characters. marked's output is
  // sanitized through DOMPurify before going into {@html} - reply text can
  // be influenced by whatever the agent just fetched (web_fetch, browser_*),
  // so it isn't safe to trust as HTML outright.
  function renderMarkdown(text) {
    return DOMPurify.sanitize(marked.parse(text || ''));
  }

  // Session sidebar previews are the raw last message - stripped to plain
  // text so a reply full of **bold**/tables/lists doesn't show its syntax
  // characters in a one-line title.
  function stripMarkdown(text) {
    if (!text) return '';
    return text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^>\s?/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*\d+\.\s+/gm, '')
      // Table separator rows (|---|:--:|---|) and standalone horizontal
      // rules (---, ***, ___) - before pipe-stripping turns them into
      // loose dash clutter instead of disappearing cleanly.
      .replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, '')
      .replace(/\|/g, ' ')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/_([^_]+)_/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function formatSessionTime(epochSeconds) {
    if (!epochSeconds) return '';
    return new Date(epochSeconds * 1000).toLocaleString();
  }

  function formatFileSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  afterUpdate(() => {
    if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
  });

  onMount(() => {
    loadCapabilities();
    loadSessions();
    selectSession($chat.sessionId); // loads from the server only if this conversation is not already in memory
  });

  function switchSession(id) {
    sessionSidebarOpen = false;
    sendError = '';
    selectSession(id);
  }

  async function send() {
    const text = input.trim();
    if ((!text && attached.length === 0) || sending) return;
    const toSend = attached;
    input = '';
    attached = [];
    sendError = '';
    const result = await sendMessage({ text, files: toSend });
    if (!result.ok) {
      // Give back what was typed: nothing is lost when a send fails.
      draft.input = text;
      draft.attached = toSend;
      input = text;
      attached = toSend;
    }
  }

  function onKeydown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  function newSession() {
    startNewChat();
    sendError = '';
    sessionSidebarOpen = false;
  }

  async function deleteSession(id, event) {
    event.stopPropagation();
    if (!confirm('Delete this chat? This removes its history permanently.')) return;
    deletingSessionId = id;
    try {
      await api.delete(`/api/chat/sessions/${id}`);
      forgetThread(id);
      if (id === sessionId) newSession();
    } catch (e) {
      sendError = e instanceof ApiError ? e.message : 'Failed to delete session.';
    } finally {
      deletingSessionId = null;
    }
  }

  function basename(source) {
    return source.split(/[\\/]/).pop();
  }
</script>

<div class="chat-page">
  {#if sessionSidebarOpen}
    <div class="session-sidebar-backdrop" role="presentation" on:click={() => (sessionSidebarOpen = false)}></div>
  {/if}
  <aside class="session-sidebar" class:open={sessionSidebarOpen}>
    <div class="session-sidebar-header">
      <span>Chats</span>
      <button class="btn secondary small" type="button" on:click={newSession}>New</button>
    </div>
    <div class="session-list">
      {#if sessionsLoading}
        <p class="muted session-list-empty">Loading...</p>
      {:else if sessionsError}
        <p class="error-text session-list-empty">{sessionsError}</p>
      {:else if sessions.length === 0}
        <p class="muted session-list-empty">No past chats yet.</p>
      {/if}
      {#each sessions as s (s.sessionId)}
        <button
          class="session-item"
          class:active={s.sessionId === sessionId}
          type="button"
          on:click={() => switchSession(s.sessionId)}
        >
          <span class="session-item-preview">{stripMarkdown(s.preview) || '(empty)'}</span>
          <span class="session-item-meta">
            {#if s.pending || runningIds.has(s.sessionId)}<span class="working"><span class="working-dot"></span>working...</span>{:else}{formatSessionTime(s.lastMessageAt)} - {s.messageCount} msg{s.messageCount !== 1 ? 's' : ''}{/if}
          </span>
          <span
            class="session-item-delete"
            role="button"
            tabindex="0"
            on:click={(e) => deleteSession(s.sessionId, e)}
            on:keydown={(e) => { if (e.key === 'Enter') deleteSession(s.sessionId, e); }}
            aria-label="Delete chat"
          >
            <Icon name="trash" />
          </span>
        </button>
      {/each}
    </div>
  </aside>

  <div
    class="chat-main"
    on:dragenter|preventDefault={() => (dragDepth += 1)}
    on:dragover|preventDefault
    on:dragleave={() => (dragDepth = Math.max(0, dragDepth - 1))}
    on:drop|preventDefault={onDrop}
  >
    {#if dragging}
      <div class="drop-overlay"><Icon name="paperclip" /> Drop files to attach</div>
    {/if}
    <header class="chat-header">
      <button
        type="button"
        class="session-sidebar-toggle"
        aria-label="Toggle chat list"
        on:click={() => (sessionSidebarOpen = !sessionSidebarOpen)}
      >
        <Icon name="message-circle" />
      </button>
      <div>
        <h1>Chat</h1>
        <span class="hint">Talk to the agent directly - separate from any connected channel.</span>
      </div>
    </header>

    <div class="chat-scroll" bind:this={scrollEl}>
      {#if loadingHistory}
        <p class="muted chat-empty">Loading...</p>
      {:else if messages.length === 0}
        <p class="muted chat-empty">Send a message to start.</p>
      {/if}
      {#each messages as msg, i}
        <div class="chat-message {msg.role}">
          <div class="chat-bubble">
            {#if msg.role === 'assistant' && msg.toolsUsed && msg.toolsUsed.length > 0}
              <details class="agent-thinking" open>
                <summary>
                  {#if msg.streaming}
                    Working... ({msg.toolsUsed.length} tool{msg.toolsUsed.length !== 1 ? 's' : ''} so far)
                  {:else}
                    Process steps ({msg.toolsUsed.length} tool{msg.toolsUsed.length !== 1 ? 's' : ''}, {msg.iterations} iteration{msg.iterations !== 1 ? 's' : ''})
                  {/if}
                </summary>
                <div class="think-steps">
                  {#each msg.toolsUsed as tool}
                    <div class="think-step"><Icon name={iconFor(tool)} /> {tool}</div>
                  {/each}
                </div>
              </details>
            {/if}
            {#if msg.role === 'assistant' && msg.streaming && !msg.content}
              <div class="chat-bubble-text typing-inline">
                <span class="dot"></span><span class="dot"></span><span class="dot"></span>
              </div>
            {:else}
              {#if msg.role === 'user' && msg.files && msg.files.length > 0}
                <div class="user-files">
                  {#each msg.files as f}
                    {#if f.url}
                      <img class="user-file-thumb" src={f.url} alt={f.name} />
                    {:else}
                      <span class="user-file-chip"><Icon name="file" /> <span class="user-file-name">{f.name}</span> <span class="user-file-size">{f.sizeLabel}</span></span>
                    {/if}
                  {/each}
                </div>
              {/if}
              {#if msg.content}<div class="chat-bubble-text">{@html renderMarkdown(msg.content)}</div>{/if}
              {#if msg.role === 'assistant' && msg.content && !msg.streaming && voiceStatus?.available}
                <button type="button" class="listen-btn" on:click={() => listen(i, msg.content)} title={speakingIndex === i ? 'Stop' : 'Listen'} aria-label={speakingIndex === i ? 'Stop reading' : 'Read aloud'}>
                  <Icon name="volume" /> {speakingIndex === i ? 'Stop' : 'Listen'}
                </button>
              {/if}
            {/if}
            {#if msg.role === 'assistant' && msg.attachments && msg.attachments.length > 0}
              <div class="attachments-list">
                {#each msg.attachments as att}
                  {#if att.mimeType?.startsWith('audio/')}
                    <audio class="attachment-audio" controls src={withBase(att.url)}></audio>
                  {:else if att.mimeType?.startsWith('video/')}
                    <!-- svelte-ignore a11y-media-has-caption -->
                    <video class="attachment-video" controls src={withBase(att.url)}></video>
                  {/if}
                  <a class="attachment-card" href={withBase(att.url)} download={att.filename} target="_blank" rel="noopener">
                    <Icon name="file" />
                    <span class="attachment-info">
                      <span class="attachment-name">{att.filename}</span>
                      <span class="attachment-size">{formatFileSize(att.size)}</span>
                    </span>
                    <Icon name="download" />
                  </a>
                {/each}
              </div>
            {/if}
            {#if msg.role === 'assistant' && msg.retrievedDocuments && msg.retrievedDocuments.length > 0}
              <details class="rag-sources">
                <summary><Icon name="database" /> Sources ({msg.retrievedDocuments.length})</summary>
                <div class="sources-list">
                  {#each msg.retrievedDocuments as doc}
                    <div class="source-item">
                      <div class="source-title">{basename(doc.source)}</div>
                      <div class="source-snippet">{doc.excerpt}</div>
                      <div class="source-score">Relevance: {Math.round(doc.score * 100)}%</div>
                    </div>
                  {/each}
                </div>
              </details>
            {/if}
          </div>
        </div>
      {/each}
    </div>

    {#if sendError || thread.error}<p class="error-text chat-error">{sendError || thread.error}</p>{/if}

    {#if attached.length > 0}
      <div class="attach-strip">
        {#each attached as a (a.id)}
          <div class="attach-item">
            {#if a.url}<img src={a.url} alt={a.file.name} />{:else}<Icon name="file" />{/if}
            <span class="attach-meta"><span class="attach-name">{a.file.name}</span><span class="attach-size">{formatFileSize(a.file.size)}</span></span>
            <button type="button" class="attach-remove" aria-label="Remove {a.file.name}" on:click={() => removeAttached(a.id)}><Icon name="x" /></button>
          </div>
        {/each}
      </div>
      {#if needsVisionNote}
        <p class="vision-note">This model cannot see images directly. The file is still saved and the agent is told where it is, so it can try to read it with its tools.</p>
      {/if}
    {/if}

    <form class="chat-input-bar" on:submit|preventDefault={send}>
      <input type="file" multiple bind:this={fileInput} on:change={(e) => { addFiles(e.currentTarget.files); e.currentTarget.value = ''; }} hidden />
      <button type="button" class="attach-btn" title="Attach images or files" aria-label="Attach images or files" disabled={sending} on:click={() => fileInput.click()}>
        <Icon name="paperclip" />
      </button>
      {#if voiceStatus?.available && voiceStatus?.transcribe}
        <button type="button" class="attach-btn" class:recording title={recording ? 'Stop and send' : 'Record a voice message'} aria-label={recording ? 'Stop recording and send' : 'Record a voice message'} disabled={sending && !recording} on:click={toggleRecording}>
          <Icon name="mic" />{#if recording}<span class="rec-time">{Math.floor(recordSeconds / 60)}:{String(recordSeconds % 60).padStart(2, '0')}</span>{/if}
        </button>
      {/if}
      <textarea
        bind:value={input}
        on:keydown={onKeydown}
        on:paste={onPaste}
        placeholder="Write a message, or attach / paste / drop an image..."
        rows="1"
        disabled={sending}
      ></textarea>
      <button class="btn primary" type="submit" disabled={sending || (!input.trim() && attached.length === 0)}>Send</button>
    </form>
  </div>
</div>

<style>
  .listen-btn { margin-top: 6px; display: inline-flex; align-items: center; gap: 4px; font-size: 12px; background: none; border: 1px solid var(--border); border-radius: 999px; padding: 2px 10px; color: var(--text-muted, #64748b); cursor: pointer; }
  .listen-btn:hover { color: var(--primary); border-color: var(--primary); }
  .attach-btn.recording { color: #fff; background: var(--danger); border-color: var(--danger); }
  .rec-time { font-size: 11px; margin-left: 4px; font-variant-numeric: tabular-nums; }
  .attachment-audio { width: 100%; max-width: 360px; margin-bottom: 6px; }
  .attachment-video { width: 100%; max-width: 420px; border-radius: 8px; margin-bottom: 6px; }
  .chat-main { position: relative; }
  .working { display: inline-flex; align-items: center; gap: 0.35rem; color: var(--primary-dark); font-weight: 600; }
  .working-dot { width: 0.45rem; height: 0.45rem; border-radius: 50%; background: var(--primary); animation: pulse 1.1s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% { opacity: 0.25; } 50% { opacity: 1; } }
  .drop-overlay {
    position: absolute;
    inset: 0;
    z-index: 20;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    font-weight: 600;
    color: var(--primary-dark);
    background: color-mix(in srgb, var(--primary) 10%, var(--surface));
    border: 2px dashed var(--primary);
    border-radius: 0.75rem;
    pointer-events: none;
  }
  .user-files { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-bottom: 0.4rem; }
  .user-file-thumb { max-width: 220px; max-height: 160px; min-width: 2.5rem; min-height: 2.5rem; object-fit: cover; border-radius: 0.5rem; display: block; }
  .user-file-chip {
    display: inline-flex; align-items: center; gap: 0.35rem;
    padding: 0.25rem 0.55rem; border-radius: 0.5rem;
    background: rgba(255, 255, 255, 0.22); font-size: 0.8rem;
  }
  .user-file-name { max-width: 14rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .user-file-size { opacity: 0.75; }
  .attach-strip { display: flex; flex-wrap: wrap; gap: 0.5rem; padding: 0.6rem 1.25rem 0; }
  .attach-item {
    position: relative; display: flex; align-items: center; gap: 0.5rem;
    padding: 0.35rem 1.7rem 0.35rem 0.4rem; background: var(--surface);
    border: 1px solid var(--border); border-radius: 0.6rem; max-width: 16rem;
  }
  .attach-item img { width: 2.4rem; height: 2.4rem; object-fit: cover; border-radius: 0.4rem; }
  .attach-meta { display: flex; flex-direction: column; min-width: 0; }
  .attach-name { font-size: 0.8rem; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .attach-size { font-size: 0.7rem; color: var(--text-muted); }
  .attach-remove {
    position: absolute; top: 0.2rem; right: 0.2rem; width: 1.3rem; height: 1.3rem;
    display: flex; align-items: center; justify-content: center;
    border: none; border-radius: 50%; background: var(--surface-alt); color: var(--text-secondary); cursor: pointer; font-size: 0.8rem;
  }
  .attach-remove:hover { background: var(--border); }
  .vision-note { margin: 0.4rem 1.25rem 0; font-size: 0.78rem; color: var(--text-muted); }
  .attach-btn {
    flex-shrink: 0; align-self: flex-end; width: 2.4rem; height: 2.4rem;
    display: flex; align-items: center; justify-content: center;
    border: 1px solid var(--border); border-radius: 0.6rem; background: var(--surface);
    color: var(--text-secondary); font-size: 1.1rem; cursor: pointer;
  }
  .attach-btn:hover:not(:disabled) { background: var(--surface-alt); color: var(--primary-dark); }
  .attach-btn:disabled { opacity: 0.5; cursor: not-allowed; }

  .chat-page {
    display: flex;
    height: 100%;
    width: 100%;
  }

  .session-sidebar {
    width: 260px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--border);
    background: var(--surface);
  }

  .session-sidebar-backdrop {
    display: none;
  }

  .session-sidebar-toggle {
    display: none;
    align-items: center;
    justify-content: center;
    width: 2.25rem;
    height: 2.25rem;
    flex-shrink: 0;
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    background: var(--surface);
    color: var(--text-secondary);
    font-size: 1.1rem;
    cursor: pointer;
    margin-right: 0.75rem;
  }

  .session-sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1.1rem 1rem 0.75rem;
    font-size: 0.85rem;
    font-weight: 700;
    color: var(--text-secondary);
  }
  .session-list {
    flex: 1;
    overflow-y: auto;
    padding: 0 0.6rem 0.6rem;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }
  .session-list-empty {
    padding: 0.5rem;
    font-size: 0.8rem;
  }
  .session-item {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.15rem;
    width: 100%;
    text-align: left;
    padding: 0.55rem 1.9rem 0.55rem 0.65rem;
    border-radius: 0.5rem;
    border: none;
    background: none;
    cursor: pointer;
    font-family: inherit;
  }
  .session-item:hover {
    background: var(--surface-alt);
  }
  .session-item.active {
    background: color-mix(in srgb, var(--primary) 12%, transparent);
  }
  .session-item-preview {
    font-size: 0.82rem;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  .session-item-meta {
    font-size: 0.7rem;
    color: var(--text-muted);
  }
  .session-item-delete {
    position: absolute;
    right: 0.5rem;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.4rem;
    height: 1.4rem;
    border-radius: 0.35rem;
    color: var(--text-muted);
    opacity: 0;
  }
  .session-item:hover .session-item-delete {
    opacity: 1;
  }
  .session-item-delete:hover {
    background: color-mix(in srgb, var(--danger) 15%, transparent);
    color: var(--danger);
  }

  .chat-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .chat-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1.5rem 2rem 1rem;
    border-bottom: 1px solid var(--border);
  }
  .chat-header h1 {
    margin-bottom: 0.15rem;
  }
  .chat-header .hint {
    margin-top: 0;
  }

  .chat-scroll {
    flex: 1;
    overflow-y: auto;
    padding: 1.5rem 2rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .chat-empty {
    margin: auto;
  }

  .chat-message {
    display: flex;
  }
  .chat-message.user {
    justify-content: flex-end;
  }
  .chat-message.assistant {
    justify-content: flex-start;
  }

  .chat-bubble {
    max-width: min(70ch, 80%);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 0.9rem;
    padding: 0.85rem 1.05rem;
  }
  .chat-message.user .chat-bubble {
    background: var(--primary);
    border-color: var(--primary);
    color: #fff;
  }

  .chat-bubble-text {
    font-size: 0.95rem;
    line-height: 1.55;
    white-space: normal;
  }

  /* Markdown rendered via {@html} isn't reachable by normal scoped styles. */
  :global(.chat-bubble-text > *:first-child) { margin-top: 0; }
  :global(.chat-bubble-text > *:last-child) { margin-bottom: 0; }
  :global(.chat-bubble-text p) { margin: 0 0 0.6rem; }
  :global(.chat-bubble-text ul),
  :global(.chat-bubble-text ol) { margin: 0 0 0.6rem; padding-left: 1.3rem; }
  :global(.chat-bubble-text li) { margin: 0.15rem 0; }
  :global(.chat-bubble-text h1),
  :global(.chat-bubble-text h2),
  :global(.chat-bubble-text h3) { margin: 0.9rem 0 0.5rem; font-size: 1.05em; line-height: 1.3; }
  :global(.chat-bubble-text strong) { font-weight: 700; }
  :global(.chat-bubble-text a) { color: inherit; text-decoration: underline; }
  :global(.chat-bubble-text code) {
    font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
    font-size: 0.85em;
    background: rgba(127, 127, 127, 0.18);
    padding: 0.1rem 0.35rem;
    border-radius: 0.25rem;
  }
  :global(.chat-bubble-text pre) {
    background: rgba(127, 127, 127, 0.12);
    border-radius: 0.5rem;
    padding: 0.75rem 0.9rem;
    overflow-x: auto;
    margin: 0 0 0.6rem;
  }
  :global(.chat-bubble-text pre code) {
    background: none;
    padding: 0;
  }
  :global(.chat-bubble-text blockquote) {
    margin: 0 0 0.6rem;
    padding-left: 0.75rem;
    border-left: 3px solid rgba(127, 127, 127, 0.35);
    color: inherit;
    opacity: 0.85;
  }
  :global(.chat-bubble-text table) {
    border-collapse: collapse;
    width: 100%;
    margin: 0 0 0.6rem;
    font-size: 0.88em;
    display: block;
    overflow-x: auto;
    /* A wide table shouldn't stretch the whole bubble - just scroll within it. */
    max-width: 100%;
  }
  :global(.chat-bubble-text th),
  :global(.chat-bubble-text td) {
    border: 1px solid rgba(127, 127, 127, 0.3);
    padding: 0.4rem 0.6rem;
    text-align: left;
  }
  :global(.chat-bubble-text th) {
    background: rgba(127, 127, 127, 0.12);
    font-weight: 600;
  }
  :global(.chat-bubble-text hr) {
    border: none;
    border-top: 1px solid rgba(127, 127, 127, 0.3);
    margin: 0.75rem 0;
  }

  .typing-inline {
    display: flex;
    gap: 0.3rem;
    padding: 0.2rem 0;
  }
  .typing-inline .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-muted);
    animation: pulse 1.2s infinite ease-in-out;
  }
  .typing-inline .dot:nth-child(2) { animation-delay: 0.2s; }
  .typing-inline .dot:nth-child(3) { animation-delay: 0.4s; }
  @keyframes pulse {
    0%, 80%, 100% { opacity: 0.3; }
    40% { opacity: 1; }
  }

  .agent-thinking {
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    padding: 0.5rem 0.75rem;
    margin-bottom: 0.6rem;
    font-size: 0.8rem;
    color: var(--text-secondary);
    background: var(--surface-alt);
  }
  .agent-thinking summary {
    cursor: pointer;
    font-weight: 500;
    color: var(--text-primary);
    user-select: none;
    list-style: none;
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .agent-thinking summary::-webkit-details-marker { display: none; }
  .agent-thinking[open] summary { margin-bottom: 0.5rem; }
  .think-steps {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    padding-left: 0.2rem;
  }
  .think-step {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.8rem;
  }

  .rag-sources {
    margin-top: 0.6rem;
    font-size: 0.8rem;
  }
  .rag-sources summary {
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    color: var(--text-muted);
    user-select: none;
  }
  .sources-list {
    margin-top: 0.5rem;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }
  .source-item {
    background: var(--surface-alt);
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    padding: 0.5rem 0.65rem;
  }
  .source-title {
    font-weight: 600;
    font-size: 0.8rem;
  }
  .source-snippet {
    color: var(--text-secondary);
    font-size: 0.78rem;
    margin: 0.15rem 0;
  }
  .source-score {
    color: var(--text-muted);
    font-size: 0.72rem;
  }

  .attachments-list {
    margin-top: 0.6rem;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }
  .attachment-card {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    background: var(--surface-alt);
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    padding: 0.55rem 0.75rem;
    text-decoration: none;
    color: inherit;
    transition: border-color 0.15s ease;
  }
  .attachment-card:hover {
    border-color: var(--primary);
  }
  .attachment-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .attachment-name {
    font-size: 0.85rem;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .attachment-size {
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .chat-error {
    margin: 0 2rem;
  }

  .chat-input-bar {
    display: flex;
    align-items: flex-end;
    gap: 0.75rem;
    padding: 1rem 2rem 1.5rem;
    border-top: 1px solid var(--border);
  }
  .chat-input-bar textarea {
    flex: 1;
    resize: none;
    max-height: 8rem;
    font-family: inherit;
    font-size: 0.9rem;
    color: var(--text-primary);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 0.6rem;
    padding: 0.65rem 0.85rem;
  }
  .chat-input-bar textarea:focus {
    outline: none;
    border-color: var(--primary);
  }

  @media (max-width: 768px) {
    .session-sidebar-toggle {
      display: flex;
    }

    .chat-header {
      justify-content: flex-start;
      /* Room for the app shell's own fixed hamburger button (top: 0.75rem; left: 0.75rem; width: 2.5rem). */
      padding: 1rem 1rem 0.85rem 3.75rem;
    }

    .session-sidebar {
      position: fixed;
      inset: 0 20% 0 0;
      z-index: 25;
      transform: translateX(-100%);
      transition: transform 0.2s ease;
      box-shadow: 2px 0 12px rgba(0, 0, 0, 0.15);
    }
    .session-sidebar.open {
      transform: translateX(0);
    }

    .session-sidebar-backdrop {
      display: block;
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.4);
      z-index: 20;
    }

    /* No hover on touch - the delete button needs to just be visible. */
    .session-item-delete {
      opacity: 1;
    }

    .chat-scroll {
      padding: 1.1rem 1rem;
    }

    .chat-bubble {
      max-width: 90%;
    }

    .chat-error {
      margin: 0 1rem;
    }

    .chat-input-bar {
      padding: 0.85rem 1rem 1.1rem;
    }
  }
</style>
