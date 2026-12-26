/**
 * @module media/exec
 * SvaraJS - run a program where the agent's files are: on this machine, or inside its sandbox container.
 * Used by video editing (ffmpeg) and computer use (xdotool, screenshots). Arguments are an argv array, never a shell
 * string built from user input.
 */

import { spawn } from 'child_process';
import { dockerExec } from '../tools/builtin/dockerExec.js';

export interface WorkPlace {
  backend?: 'local' | 'docker';
  dockerContainer?: string;
  /** Folder the agent works in (container path for docker). */
  rootDir?: string;
}

export interface ExecResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number | null;
}

export async function execIn(place: WorkPlace, argv: string[], opts: { timeout?: number; maxBytes?: number; env?: Record<string, string>; input?: Buffer } = {}): Promise<ExecResult> {
  const timeout = opts.timeout ?? 120_000;
  if (place.backend === 'docker') {
    if (!place.dockerContainer) throw new Error('No sandbox container is set for this agent.');
    const vars = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
    const envArgs = vars.length ? ['env', ...vars] : [];
    const wd = place.rootDir ?? '/workspace';
    return dockerExec(place.dockerContainer, ['sh', '-c', 'cd "$1" 2>/dev/null; shift; exec "$@"', 'sh', wd, ...envArgs, ...argv], { timeout, maxBytes: opts.maxBytes, input: opts.input });
  }
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: place.rootDir ?? process.cwd(), env: { ...process.env, ...(opts.env ?? {}) } });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    const max = opts.maxBytes ?? 50_000_000;
    const killer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', (c: Buffer) => { size += c.length; if (size <= max) chunks.push(c); });
    child.stderr.on('data', (c) => { if (stderr.length < 20_000) stderr += c.toString(); });
    child.on('error', (err) => { clearTimeout(killer); reject(err); });
    child.on('close', (code) => { clearTimeout(killer); resolve({ stdout: Buffer.concat(chunks), stderr: stderr.trim(), exitCode: code }); });
    if (opts.input) child.stdin.end(opts.input); else child.stdin.end();
  });
}

/** Is `program` installed where the agent works? */
export async function hasProgram(place: WorkPlace, program: string): Promise<boolean> {
  try {
    const r = await execIn(place, ['sh', '-c', 'command -v "$1" >/dev/null 2>&1', 'sh', program], { timeout: 15_000 });
    return r.exitCode === 0;
  } catch {
    return false;
  }
}
