/**
 * @module tools/builtin/sendFile
 * SvaraJS - hands a file the agent already created back to the user
 *
 * `file_write` and scripts run through `terminal_exec` (e.g. the docx/xlsx/pptx
 * skills) leave their output sitting on the server's local disk - invisible to
 * whoever is chatting with the agent, in every channel. `send_file` registers
 * an existing file under a random capability token and queues it as an
 * attachment for the reply currently being generated; `agent.ts` drains that
 * queue after the tool-calling loop and channels/the dashboard use the token
 * to actually deliver the bytes (upload to Telegram/Discord/etc, or serve it
 * over HTTP for the web chat's download link).
 *
 * The registry is in-memory only and does not survive a process restart -
 * same tradeoff as the shared browser instance in builtin/browser.ts. Entries
 * older than FILE_TTL_MS are pruned so long-running processes don't leak
 * memory over files nobody ever downloaded.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { validateWithinDir } from '../../security/pathGuard.js';
import type { Tool } from '../../types.js';
import { containerPath, dockerExec } from './dockerExec.js';

export interface RegisteredFile {
  absolutePath: string;
  filename: string;
  mimeType?: string;
  size: number;
  sessionId: string;
  createdAt: number;
  /** A copy taken out of a container (docker backend) - deleted when it expires. */
  staged?: boolean;
}

const MIME_TYPES: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.html': 'text/html',
};

export function mimeTypeOf(filename: string): string | undefined {
  return MIME_TYPES[path.extname(filename).toLowerCase()];
}

const FILE_TTL_MS = 24 * 60 * 60 * 1000;

const registry = new Map<string, RegisteredFile>();
const pendingBySession = new Map<string, string[]>();

function pruneExpired(): void {
  const cutoff = Date.now() - FILE_TTL_MS;
  for (const [token, file] of registry) {
    if (file.createdAt < cutoff) {
      registry.delete(token);
      if (file.staged) void fs.rm(file.absolutePath, { force: true }).catch(() => {});
    }
  }
}

/** Looks up a registered file by its capability token. Used by the dashboard's download route and by channels resolving an attachment to real bytes. */
export function getRegisteredFile(token: string): RegisteredFile | undefined {
  return registry.get(token);
}

/** Drains (and clears) the attachment tokens queued for a session during the turn that just finished. Called once by agent.ts after the tool-calling loop. */
export function drainPendingTokens(sessionId: string): string[] {
  const tokens = pendingBySession.get(sessionId) ?? [];
  pendingBySession.delete(sessionId);
  return tokens;
}

/**
 * Attaches bytes made in this process (a voice reply, a downloaded video) to the reply of `sessionId`, exactly like a
 * file passed to send_file. The bytes are written to the outbox folder and removed when the link expires.
 */
export async function attachBuffer(sessionId: string, data: Buffer, filename: string, opts: { mimeType?: string; stagingDir?: string } = {}): Promise<{ token: string; path: string }> {
  pruneExpired();
  const token = crypto.randomUUID();
  const stagingDir = opts.stagingDir ?? path.join(process.cwd(), '.svara', 'outbox');
  await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const absolutePath = path.join(stagingDir, `${token}${path.extname(filename).toLowerCase()}`);
  await fs.writeFile(absolutePath, data, { mode: 0o600 });
  registry.set(token, {
    absolutePath, filename, mimeType: opts.mimeType ?? mimeTypeOf(filename), size: data.length, sessionId, createdAt: Date.now(), staged: true,
  });
  const tokens = pendingBySession.get(sessionId) ?? [];
  tokens.push(token);
  pendingBySession.set(sessionId, tokens);
  return { token, path: absolutePath };
}

/** Registers a file for a channel to send outside a turn (e.g. a voice reply): returns its token without queueing it. */
export async function stageBuffer(data: Buffer, filename: string, opts: { mimeType?: string; sessionId?: string; stagingDir?: string } = {}): Promise<string> {
  pruneExpired();
  const token = crypto.randomUUID();
  const stagingDir = opts.stagingDir ?? path.join(process.cwd(), '.svara', 'outbox');
  await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const absolutePath = path.join(stagingDir, `${token}${path.extname(filename).toLowerCase()}`);
  await fs.writeFile(absolutePath, data, { mode: 0o600 });
  registry.set(token, {
    absolutePath, filename, mimeType: opts.mimeType ?? mimeTypeOf(filename), size: data.length, sessionId: opts.sessionId ?? '', createdAt: Date.now(), staged: true,
  });
  return token;
}

/** Writes bytes into the agent's working folder (or its sandbox container) at `reqPath`, creating folders. */
export async function writeAgentFile(
  opts: Pick<SendFileToolOptions, 'rootDir' | 'backend' | 'dockerContainer'>,
  reqPath: string,
  data: Buffer,
): Promise<string> {
  if (opts.backend === 'docker') {
    const inContainer = containerPath(reqPath, opts.rootDir ?? '/workspace');
    const r = await dockerExec(opts.dockerContainer!, ['sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', inContainer], { input: data, timeout: 120_000 });
    if (r.exitCode !== 0) throw new Error(r.stderr || `Could not write ${reqPath}`);
    return inContainer;
  }
  const resolved = validateWithinDir(reqPath, opts.rootDir ?? process.cwd());
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, data);
  return resolved;
}

export interface SendFileToolOptions {
  /** Directory the agent (and this tool) is confined to. @default process.cwd() */
  rootDir?: string;
  /** Max attachable file size in bytes - keeps a runaway generated file from breaking delivery (e.g. Telegram's bot API caps documents at 50MB). @default 20_000_000 */
  maxFileSize?: number;
  /** `'docker'`: the file lives in a container (see the filesystem tools' docker backend) and is copied out to `stagingDir`. */
  backend?: 'local' | 'docker';
  dockerContainer?: string;
  /** Host folder for copies taken out of the container. @default <cwd>/.svara/outbox */
  stagingDir?: string;
}

/**
 * Reads a file the agent made, from its working directory or its sandbox container (docker backend).
 * Throws with a readable message when it is missing or larger than `maxBytes`.
 */
export async function readAgentFile(
  opts: Pick<SendFileToolOptions, 'rootDir' | 'backend' | 'dockerContainer'>,
  reqPath: string,
  maxBytes: number,
): Promise<Buffer> {
  const docker = opts.backend === 'docker';
  if (docker) {
    const inContainer = containerPath(reqPath, opts.rootDir ?? '/workspace');
    const r = await dockerExec(opts.dockerContainer!, ['sh', '-c',
      'if [ ! -f "$1" ]; then echo "File not found: $1" >&2; exit 3; fi; '
      + 's=$(wc -c < "$1" | tr -d "[:space:]"); if [ "$s" -gt "$2" ]; then echo "File is $s bytes, over the $2-byte limit." >&2; exit 4; fi; cat -- "$1"',
      'sh', inContainer, String(maxBytes)], { maxBytes: maxBytes + 1 });
    if (r.exitCode !== 0) throw new Error(r.stderr || `File not found: ${reqPath}`);
    return r.stdout;
  }
  const resolved = validateWithinDir(reqPath, opts.rootDir ?? process.cwd());
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`File not found: ${reqPath}`);
  if (stat.size > maxBytes) throw new Error(`File is ${stat.size} bytes, over the ${maxBytes}-byte limit.`);
  return fs.readFile(resolved);
}

export function createSendFileTool(opts: SendFileToolOptions = {}): Tool {
  const docker = opts.backend === 'docker';
  if (docker && !opts.dockerContainer) throw new Error('[SvaraJS] createSendFileTool: "dockerContainer" is required when backend is "docker".');
  const rootDir = opts.rootDir ?? (docker ? '/workspace' : process.cwd());
  const stagingDir = opts.stagingDir ?? path.join(process.cwd(), '.svara', 'outbox');
  const maxFileSize = opts.maxFileSize ?? 20_000_000;

  return {
    name: 'send_file',
    description:
      'Attach a file you already created on disk (via file_write, or a script run through terminal_exec - e.g. ' +
      'the docx/xlsx/pptx skills) to your reply, so the user actually receives it: as a download link in the web ' +
      'chat, or as a document in Telegram/Discord/Slack/WhatsApp. Call this once per file, after it exists. A file ' +
      'you generate but never pass to send_file stays invisible to the user - do not just report a file path.',
    parameters: {
      path: { type: 'string', description: "File path, relative to the agent's working directory", required: true },
      filename: { type: 'string', description: 'Display name shown to the user (defaults to the actual filename)' },
    },
    async run({ path: reqPath, filename }, ctx) {
      pruneExpired();
      const token = crypto.randomUUID();
      let resolved: string;
      let size: number;
      let staged = false;
      if (docker) {
        const inContainer = containerPath(String(reqPath), rootDir);
        const r = await dockerExec(opts.dockerContainer!, ['sh', '-c',
          'if [ ! -f "$1" ]; then echo "File not found: $1" >&2; exit 3; fi; '
          + 's=$(wc -c < "$1" | tr -d "[:space:]"); if [ "$s" -gt "$2" ]; then echo "File is $s bytes, exceeds the $2-byte attach limit." >&2; exit 4; fi; cat -- "$1"',
          'sh', inContainer, String(maxFileSize)], { maxBytes: maxFileSize + 1 });
        if (r.exitCode !== 0) return { error: r.stderr || `File not found: ${reqPath}` };
        await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 });
        resolved = path.join(stagingDir, `${token}${path.posix.extname(inContainer).toLowerCase()}`);
        await fs.writeFile(resolved, r.stdout, { mode: 0o600 });
        size = r.stdout.length;
        staged = true;
      } else {
        resolved = validateWithinDir(String(reqPath), rootDir);
        const stat = await fs.stat(resolved).catch(() => null);
        if (!stat || !stat.isFile()) {
          return { error: `File not found: ${reqPath}` };
        }
        if (stat.size > maxFileSize) {
          return { error: `File is ${stat.size} bytes, exceeds the ${maxFileSize}-byte attach limit.` };
        }
        size = stat.size;
      }

      const displayName = filename ? String(filename) : path.posix.basename(String(reqPath));
      registry.set(token, {
        absolutePath: resolved,
        filename: displayName,
        mimeType: mimeTypeOf(displayName) ?? mimeTypeOf(resolved),
        size,
        sessionId: ctx.sessionId,
        createdAt: Date.now(),
        staged,
      });

      const tokens = pendingBySession.get(ctx.sessionId) ?? [];
      tokens.push(token);
      pendingBySession.set(ctx.sessionId, tokens);

      return { attached: displayName, size };
    },
  };
}
