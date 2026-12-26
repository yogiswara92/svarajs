<script>
  import { onMount } from 'svelte';
  import { api, ApiError } from '../../lib/api';
  import RestartBanner from '../../components/RestartBanner.svelte';

  let loading = true;
  let loadError = '';
  let saving = false;
  let saveError = '';
  let saved = false;
  let status = null;
  let testText = 'Hello, this is how I sound.';
  let testing = false;
  let testError = '';
  let audioUrl = '';

  let form = {
    transcribe: true, reply: 'auto', voice: '', language: '',
    baseURL: '', apiKey: '', sttModel: '', ttsModel: '', ttsVoice: '',
    videoEnabled: false, videoModel: '', videoMax: 10,
  };

  const REPLY_MODES = [
    { value: 'auto', label: 'When the user sends a voice note (recommended)' },
    { value: 'always', label: 'Always, in addition to the text' },
    { value: 'never', label: 'Never: text only' },
  ];

  function populate(config) {
    const v = config.voice || {};
    const m = config.media || {};
    form = {
      transcribe: v.transcribe !== false,
      reply: v.reply || 'auto',
      voice: v.voice || '',
      language: v.language || '',
      baseURL: m.baseURL || '',
      apiKey: m.apiKey || '',
      sttModel: m.transcription?.model || '',
      ttsModel: m.speech?.model || '',
      ttsVoice: m.speech?.voice || '',
      videoEnabled: m.video?.enabled === true,
      videoModel: m.video?.model || '',
      videoMax: m.video?.maxSeconds || 10,
    };
  }

  async function load() {
    loading = true;
    try {
      populate(await api.get('/api/config'));
      status = await api.get('/api/voice').catch(() => null);
      loadError = '';
    } catch (e) {
      loadError = e instanceof ApiError ? e.message : 'Failed to load config.';
    } finally {
      loading = false;
    }
  }
  onMount(load);

  async function save() {
    saving = true; saveError = ''; saved = false;
    try {
      const res = await api.put('/api/config', {
        voice: { transcribe: form.transcribe, reply: form.reply, voice: form.voice || undefined, language: form.language || undefined },
        media: {
          baseURL: form.baseURL || undefined,
          apiKey: form.apiKey || undefined,
          transcription: { model: form.sttModel || undefined },
          speech: { model: form.ttsModel || undefined, voice: form.ttsVoice || undefined },
          video: { enabled: form.videoEnabled, model: form.videoModel || undefined, maxSeconds: Number(form.videoMax) || undefined },
        },
      });
      saved = true;
      if (res?.config) populate(res.config);
      status = await api.get('/api/voice').catch(() => status);
    } catch (e) {
      saveError = e instanceof ApiError ? e.message : 'Failed to save settings.';
    } finally {
      saving = false;
    }
  }

  async function testVoice() {
    testing = true; testError = '';
    if (audioUrl) { URL.revokeObjectURL(audioUrl); audioUrl = ''; }
    try {
      const blob = await api.blob('/api/voice/speak', { text: testText });
      audioUrl = URL.createObjectURL(blob);
    } catch (e) {
      testError = e instanceof ApiError ? e.message : 'The speech service did not answer.';
    } finally {
      testing = false;
    }
  }
</script>

<h1>Voice & video</h1>
<p class="note">
  Voice notes in Telegram, WhatsApp and the chat, spoken answers, and AI video clips. By default they use the same
  connection as the chat model (any OpenAI-compatible API that serves <code>/audio/transcriptions</code>,
  <code>/audio/speech</code> and <code>/videos</code>).
</p>

{#if loading}
  <p class="muted">Loading...</p>
{:else if loadError}
  <p class="error-text">{loadError}</p>
{:else}
  <form class="form" on:submit|preventDefault={save}>
    {#if saveError}<p class="error-text">{saveError}</p>{/if}
    <RestartBanner show={saved} />
    {#if status && !status.available}
      <p class="error-text">No audio endpoint is available with the current AI provider. Fill in an endpoint below.</p>
    {/if}

    <h2 class="section-heading">Voice messages</h2>
    <label class="toggle-row">
      <span class="toggle-row-text" style="flex: 1">
        <span class="toggle-row-title">Understand voice notes</span>
        <span class="toggle-row-desc">Turn voice notes into text before the agent reads them</span>
      </span>
      <span class="switch"><input type="checkbox" bind:checked={form.transcribe} /><span class="switch-track"></span></span>
    </label>
    <label>
      Answer with a voice note
      <select bind:value={form.reply}>
        {#each REPLY_MODES as m}<option value={m.value}>{m.label}</option>{/each}
      </select>
      <span class="hint">Applies at once, no restart. The text answer is always sent too.</span>
    </label>
    <label>
      Voice
      <input bind:value={form.voice} placeholder="alloy, nova, shimmer, onyx, echo, fable..." />
    </label>
    <label>
      Language of the voice notes (optional)
      <input bind:value={form.language} placeholder="id" maxlength="8" />
      <span class="hint">A language code helps recognition, e.g. <code>id</code> or <code>en</code>.</span>
    </label>
    <div class="voice-test">
      <input bind:value={testText} aria-label="Text to read aloud" />
      <button type="button" class="btn secondary small" on:click={testVoice} disabled={testing || !testText.trim()}>{testing ? 'Speaking...' : 'Try the voice'}</button>
    </div>
    {#if testError}<p class="error-text">{testError}</p>{/if}
    {#if audioUrl}<audio controls autoplay src={audioUrl}></audio>{/if}

    <h2 class="section-heading">AI video</h2>
    <label class="toggle-row">
      <span class="toggle-row-text" style="flex: 1">
        <span class="toggle-row-title">Let the agent make video clips</span>
        <span class="toggle-row-desc">video_generate / video_check. Every second of video is billed by the provider; the agent asks before spending.</span>
      </span>
      <span class="switch"><input type="checkbox" bind:checked={form.videoEnabled} /><span class="switch-track"></span></span>
    </label>
    {#if form.videoEnabled}
      <label>
        Video model
        <input bind:value={form.videoModel} placeholder="e.g. bytedance/seedance-2.5-flash, google/veo-3.1-lite" />
      </label>
      <label>
        Longest clip (seconds)
        <input type="number" min="2" max="60" bind:value={form.videoMax} />
      </label>
    {/if}
    <p class="hint">Editing (video_edit: trim, join, music, captions, reframe) is always available when Filesystem is on and ffmpeg is installed.</p>

    <h2 class="section-heading">Endpoint (optional)</h2>
    <label>
      Base URL
      <input bind:value={form.baseURL} placeholder="Blank = same as the chat model, e.g. https://api.openai.com/v1" />
    </label>
    <label>
      API key
      <input type="password" bind:value={form.apiKey} placeholder="Blank = the chat model's key" autocomplete="off" />
      <span class="hint">Stored encrypted in <code>svara.config.json</code>.</span>
    </label>
    <label>
      Speech-to-text model
      <input bind:value={form.sttModel} placeholder="whisper-1" />
    </label>
    <label>
      Text-to-speech model
      <input bind:value={form.ttsModel} placeholder="gpt-4o-mini-tts" />
    </label>

    <div class="actions">
      <button class="btn primary" type="submit" disabled={saving}>{saving ? 'Saving...' : 'Save settings'}</button>
    </div>
  </form>
{/if}

<style>
  .voice-test { display: flex; gap: 8px; align-items: center; }
  .voice-test input { flex: 1; }
  audio { width: 100%; margin-top: 4px; }
</style>
