<script>
  import { onMount } from 'svelte';
  import { api, ApiError } from '../lib/api';
  import RestartBanner from '../components/RestartBanner.svelte';

  let loading = true;
  let error = '';
  let loaded = [];
  let configured = [];
  let saving = false;
  let saved = false;
  let newModule = '';

  async function load() {
    loading = true;
    try {
      const res = await api.get('/api/plugins');
      loaded = res.plugins || [];
      configured = (res.configured || []).map((p) => ({ ...p }));
      error = '';
    } catch (e) {
      error = e instanceof ApiError ? e.message : 'Failed to load plugins.';
    } finally {
      loading = false;
    }
  }
  onMount(load);

  async function persist(list) {
    saving = true; saved = false; error = '';
    try {
      await api.put('/api/plugins', { plugins: list.map((p) => ({ module: p.module, enabled: p.enabled })) });
      saved = true;
      await load();
    } catch (e) {
      error = e instanceof ApiError ? e.message : 'Failed to save.';
    } finally {
      saving = false;
    }
  }

  const toggle = (i) => { configured[i].enabled = !configured[i].enabled; persist(configured); };
  const remove = (i) => persist(configured.filter((_, j) => j !== i));
  function add() {
    const m = newModule.trim();
    if (!m) return;
    newModule = '';
    persist([...configured, { module: m, enabled: true }]);
  }
  const info = (module) => loaded.find((l) => l.source === module);
</script>

<h1>Plugins</h1>
<p class="note">
  Plugins add tools, hooks (change messages, replies and tool calls) and HTTP routes without changing SvaraJS.
  Create one with <code>svara plugin new my-plugin</code>. A plugin runs with the agent's own permissions: add only code you trust.
</p>

{#if loading}
  <p class="muted">Loading...</p>
{:else}
  {#if error}<p class="error-text">{error}</p>{/if}
  <RestartBanner show={saved} />

  {#if configured.length === 0}
    <p class="muted">No plugins yet.</p>
  {:else}
    <ul class="list">
      {#each configured as p, i (p.module)}
        {@const l = info(p.module)}
        <li class="list-item">
          <div class="plugin-row">
            <div style="flex: 1; min-width: 0">
              <div class="list-item-title">
                {l?.name || p.module}
                {#if l?.version}<span class="badge">v{l.version}</span>{/if}
                {#if p.error}<span class="badge danger">error</span>{:else if p.loaded}<span class="badge accent">running</span>{:else if p.enabled}<span class="badge">restart to load</span>{:else}<span class="badge">off</span>{/if}
              </div>
              <div class="list-item-desc">{l?.description || ''} <code>{p.module}</code></div>
              {#if p.error}<p class="error-text">{p.error}</p>{/if}
              {#if l && !l.error}
                <div class="muted small">
                  {#if l.tools.length}Tools: {l.tools.join(', ')}. {/if}
                  {#if l.hooks.length}Hooks: {l.hooks.join(', ')}. {/if}
                  {#if l.routes.length}Routes: {l.routes.join(', ')}.{/if}
                </div>
              {/if}
            </div>
            <label class="switch" title={p.enabled ? 'Turn off' : 'Turn on'}>
              <input type="checkbox" checked={p.enabled} on:change={() => toggle(i)} disabled={saving} />
              <span class="switch-track"></span>
            </label>
            <button type="button" class="btn secondary small" on:click={() => remove(i)} disabled={saving}>Remove</button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}

  <h2 class="section-heading">Add a plugin</h2>
  <form class="add-row" on:submit|preventDefault={add}>
    <input bind:value={newModule} placeholder="./plugins/my-plugin or an installed package name" />
    <button class="btn primary" type="submit" disabled={saving || !newModule.trim()}>Add</button>
  </form>
{/if}

<style>
  .plugin-row { display: flex; gap: 12px; align-items: center; }
  .add-row { display: flex; gap: 8px; }
  .add-row input { flex: 1; }
  .small { font-size: 12px; margin-top: 4px; }
</style>
