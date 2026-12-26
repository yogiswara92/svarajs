/**
 * @module skills/catalog
 * SvaraJS - the skill catalog that ships with the package
 *
 * Ready-made, reviewed skills (catalog/<id>/SKILL.md plus optional templates/scripts) an agent or its owner can
 * install with one call. Installing copies the folder into the agent's skillsDir, marked trust 'official', where it
 * can be edited like any other skill. The catalog itself is read-only.
 */

import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import type { Tool } from '../types.js';
import type { SkillRegistry } from './registry.js';
import { parseSkillFile, serializeSkill } from './parser.js';

export interface CatalogSkill {
  id: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  /** Tools the skill relies on, so a UI can say what to turn on first. */
  needs: string[];
  version?: string;
}

const ID = /^[a-z0-9][a-z0-9-]{1,60}$/;

/** Finds `catalog/` next to the package root (works from src/ in tests and from dist/ when installed). */
export function catalogDir(): string | null {
  const env = process.env.SVARA_SKILL_CATALOG;
  if (env && fsSync.existsSync(env)) return env;
  const starts = [typeof __dirname !== 'undefined' ? __dirname : '', process.cwd()].filter(Boolean);
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 6; i++) {
      const candidate = path.join(dir, 'catalog', 'skills');
      if (fsSync.existsSync(candidate) && fsSync.existsSync(path.join(dir, 'package.json'))) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

let cache: { at: number; items: CatalogSkill[] } | null = null;

export async function listCatalog(): Promise<CatalogSkill[]> {
  if (cache && Date.now() - cache.at < 60_000) return cache.items;
  const root = catalogDir();
  if (!root) return [];
  const items: CatalogSkill[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ID.test(entry.name)) continue;
    try {
      const skill = await parseSkillFile(path.join(root, entry.name, 'SKILL.md'));
      const meta = (skill.metadata ?? {}) as Record<string, unknown>;
      items.push({
        id: entry.name,
        name: skill.name,
        description: skill.description,
        category: String(meta.category ?? 'General'),
        tags: Array.isArray(skill.metadata?.tags) ? skill.metadata!.tags! : [],
        needs: Array.isArray(meta.needs) ? (meta.needs as unknown[]).map(String) : [],
        version: skill.version,
      });
    } catch { /* a broken entry is skipped, never breaks the list */ }
  }
  items.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  cache = { at: Date.now(), items };
  return items;
}

async function copyDir(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) await copyDir(src, dst);
    else if (entry.isFile()) await fs.copyFile(src, dst);
  }
}

/** Copies a catalog skill into the agent's skills. `overwrite` replaces an installed copy (an update). */
export async function installFromCatalog(registry: SkillRegistry, id: string, opts: { overwrite?: boolean } = {}): Promise<{ installed: string; updated: boolean }> {
  if (!ID.test(id)) throw new Error(`"${id}" is not a catalog skill id.`);
  const root = catalogDir();
  if (!root || !fsSync.existsSync(path.join(root, id, 'SKILL.md'))) throw new Error(`There is no "${id}" in the skill catalog.`);
  const existing = await registry.get(id);
  if (existing && !opts.overwrite) throw new Error(`"${id}" is already installed.`);
  const target = path.join(registry.dir, id);
  if (existing) await fs.rm(target, { recursive: true, force: true });
  await copyDir(path.join(root, id), target);
  // Marked as coming from the catalog (trusted, but shown as such)
  const skill = await parseSkillFile(path.join(target, 'SKILL.md'));
  const { body, id: _id, path: _p, resources: _r, ...frontmatter } = skill;
  await fs.writeFile(path.join(target, 'SKILL.md'), serializeSkill({ ...frontmatter, metadata: { ...frontmatter.metadata, trust: 'official' } }, body), 'utf-8');
  await registry.scan();
  return { installed: id, updated: !!existing };
}

export function createSkillCatalogTool(registry: SkillRegistry): Tool {
  return {
    name: 'skill_catalog',
    description:
      'Browse and install ready-made skills from the SvaraJS catalog (business playbooks: reports, invoices, follow-ups, content plans, '
      + 'meeting minutes, video promos, ...). Use "list" when a task might have a skill you do not have yet, then "install" it and read it with skill_view.',
    parameters: {
      action: { type: 'string', description: 'list or install', required: true, enum: ['list', 'install'] },
      id: { type: 'string', description: 'install: the catalog skill id' },
      query: { type: 'string', description: 'list: optional words to filter by' },
    },
    async run({ action, id, query }) {
      try {
        if (action === 'install') return await installFromCatalog(registry, String(id ?? ''));
        const installed = new Set((await registry.list()).map((s) => s.id));
        const q = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const items = (await listCatalog()).filter((s) => !q.length || q.every((w) => `${s.id} ${s.name} ${s.description} ${s.tags.join(' ')} ${s.category}`.toLowerCase().includes(w)));
        return { skills: items.map((s) => ({ id: s.id, name: s.name, category: s.category, description: s.description, installed: installed.has(s.id), needs: s.needs })) };
      } catch (err) {
        return { error: (err as Error).message };
      }
    },
  };
}
