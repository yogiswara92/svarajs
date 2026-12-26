/**
 * @module tools/builtin/computer
 * SvaraJS - computer use: look at a desktop and drive it with the mouse and keyboard
 *
 * One `computer` tool. Every action returns a fresh screenshot that the model sees (core/toolImages.ts), so it can
 * plan the next step from what is really on screen. Needs a model that can read images.
 *
 * Backends:
 * - `docker` (default for sandboxed agents): a virtual desktop inside the agent's own container (Xvfb + a window
 *   manager + xdotool + ImageMagick + Chromium). Started on first use, nothing on the host is touched.
 * - `local` on Linux: the X display in $DISPLAY (or `display`), with the same programs installed.
 * - `local` on macOS: the real screen, with `screencapture` and `cliclick` (brew install cliclick). The person must
 *   allow Screen Recording and Accessibility for the terminal that runs the agent.
 *
 * Local backends control a real computer: give them only to an agent you trust, on a machine meant for it.
 */

import os from 'os';
import fs from 'fs/promises';
import path from 'path';
import type { Tool } from '../../types.js';
import { withImages } from '../../core/toolImages.js';
import { execIn, type WorkPlace } from '../../media/exec.js';

export interface ComputerToolOptions {
  backend?: 'local' | 'docker';
  dockerContainer?: string;
  /** X display for docker / local Linux. @default ':99' in docker, $DISPLAY or ':0' locally */
  display?: string;
  /** Virtual screen size (docker). @default 1280x800 */
  width?: number;
  height?: number;
  /** Folder programs start in (container path in docker). */
  rootDir?: string;
}

type Platform = 'x11' | 'mac';
interface Shot { base64: string; width: number; height: number; scale: number }

const KEY_ALIASES: Record<string, string> = {
  enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', backspace: 'BackSpace', delete: 'Delete',
  space: 'space', up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next',
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', shift: 'shift', cmd: 'super', super: 'super', win: 'super', meta: 'super',
};

/** "Ctrl+L" -> "ctrl+l" in xdotool's names. */
function xdoKey(combo: string): string {
  return combo.split('+').map((k) => {
    const t = k.trim();
    const low = t.toLowerCase();
    if (KEY_ALIASES[low]) return KEY_ALIASES[low];
    if (/^f\d{1,2}$/i.test(t)) return t.toUpperCase();
    return t.length === 1 ? t.toLowerCase() : t;
  }).join('+');
}

const MAC_KEYS: Record<string, string> = {
  Return: 'return', Escape: 'esc', Tab: 'tab', BackSpace: 'delete', Delete: 'fwd-delete', space: 'space', Up: 'arrow-up', Down: 'arrow-down',
  Left: 'arrow-left', Right: 'arrow-right', Home: 'home', End: 'end', Prior: 'page-up', Next: 'page-down',
};

export function createComputerTool(opts: ComputerToolOptions = {}): Tool {
  const docker = (opts.backend ?? 'docker') === 'docker';
  if (docker && !opts.dockerContainer) throw new Error('[SvaraJS] createComputerTool: "dockerContainer" is required for the docker backend.');
  const platform: Platform = !docker && process.platform === 'darwin' ? 'mac' : 'x11';
  const display = opts.display ?? (docker ? ':99' : process.env.DISPLAY || ':0');
  const width = opts.width ?? 1280;
  const height = opts.height ?? 800;
  const place: WorkPlace = docker ? { backend: 'docker', dockerContainer: opts.dockerContainer, rootDir: opts.rootDir ?? '/workspace' } : { backend: 'local', rootDir: opts.rootDir };
  const env = platform === 'x11' ? { DISPLAY: display } : undefined;
  let lastScale = 1;

  const sh = async (script: string, args: string[] = [], timeout = 30_000) => {
    const r = await execIn(place, ['sh', '-c', script, 'sh', ...args], { timeout, env, maxBytes: 12_000_000 });
    if (r.exitCode !== 0) throw new Error(r.stderr.split('\n').filter(Boolean).slice(-3).join(' ') || `exit ${r.exitCode}`);
    return r.stdout;
  };

  /** Starts the virtual desktop in the container if it is not running (docker only). */
  const ensureDesktop = async () => {
    if (!docker) return;
    await sh(
      'if ! xdpyinfo >/dev/null 2>&1; then '
      + 'command -v Xvfb >/dev/null || { echo "This sandbox has no desktop (Xvfb missing)." >&2; exit 3; }; '
      + 'rm -f /tmp/.X99-lock; setsid -f Xvfb "$DISPLAY" -screen 0 "$1"x"$2"x24 -nolisten tcp >/tmp/xvfb.log 2>&1; '
      + 'for i in 1 2 3 4 5 6 7 8 9 10; do xdpyinfo >/dev/null 2>&1 && break; sleep 0.3; done; '
      + '(command -v fluxbox >/dev/null && setsid -f fluxbox >/tmp/wm.log 2>&1) || true; '
      + 'xsetroot -solid "#2b3a4a" 2>/dev/null || true; fi',
      [String(width), String(height)],
    );
  };

  const screenshot = async (): Promise<Shot> => {
    if (platform === 'mac') {
      const file = path.join(os.tmpdir(), `svara-screen-${process.pid}.jpg`);
      await sh('screencapture -x -t jpg "$1" && sips -Z 1440 "$1" >/dev/null', [file], 20_000);
      const data = await fs.readFile(file);
      await fs.rm(file, { force: true });
      const dims = await sh('system_profiler SPDisplaysDataType 2>/dev/null | awk "/UI Looks like/ {print \\$4; exit}"').then((b) => Number(b.toString().trim())).catch(() => 0);
      const w = jpegWidth(data) || 1440;
      lastScale = dims > 0 ? dims / w : 1;
      return { base64: data.toString('base64'), width: w, height: jpegHeight(data) || 900, scale: lastScale };
    }
    await ensureDesktop();
    const data = await sh('import -window root -quality 70 jpg:-', [], 20_000);
    if (!data.length) throw new Error('The screenshot came back empty.');
    lastScale = 1;
    return { base64: data.toString('base64'), width: jpegWidth(data) || width, height: jpegHeight(data) || height, scale: 1 };
  };

  const xdo = (args: string[]) => sh('xdotool "$@"', args);
  const cliclick = async (args: string[]) => {
    try { await sh('cliclick "$@"', args); } catch (err) {
      if (/not found|No such file/i.test((err as Error).message)) throw new Error('Computer use on macOS needs cliclick: run "brew install cliclick".');
      throw err;
    }
  };
  const pt = (v: unknown) => Math.round(Number(v) * (platform === 'mac' ? lastScale : 1));

  const act = async (a: Record<string, unknown>): Promise<string> => {
    const action = String(a.action);
    const x = a.x !== undefined ? pt(a.x) : undefined;
    const y = a.y !== undefined ? pt(a.y) : undefined;
    const needXY = () => { if (x === undefined || y === undefined || Number.isNaN(x) || Number.isNaN(y)) throw new Error(`${action} needs x and y (pixels on the last screenshot).`); };
    if (platform === 'x11') await ensureDesktop();

    switch (action) {
      case 'screenshot':
        return 'Took a screenshot.';
      case 'click': case 'double_click': case 'right_click': case 'middle_click': {
        needXY();
        if (platform === 'mac') {
          await cliclick([action === 'right_click' ? `rc:${x},${y}` : action === 'double_click' ? `dc:${x},${y}` : `c:${x},${y}`]);
        } else {
          const button = action === 'right_click' ? '3' : action === 'middle_click' ? '2' : '1';
          await xdo(['mousemove', '--sync', String(x), String(y), 'click', ...(action === 'double_click' ? ['--repeat', '2', '--delay', '120'] : []), button]);
        }
        return `${action.replace('_', ' ')} at ${a.x},${a.y}.`;
      }
      case 'move':
        needXY();
        if (platform === 'mac') await cliclick([`m:${x},${y}`]); else await xdo(['mousemove', '--sync', String(x), String(y)]);
        return `Moved the mouse to ${a.x},${a.y}.`;
      case 'drag': {
        needXY();
        const tx = pt(a.to_x), ty = pt(a.to_y);
        if (Number.isNaN(tx) || Number.isNaN(ty)) throw new Error('drag needs to_x and to_y.');
        if (platform === 'mac') await cliclick([`dd:${x},${y}`, `du:${tx},${ty}`]);
        else await xdo(['mousemove', '--sync', String(x), String(y), 'mousedown', '1', 'mousemove', '--sync', String(tx), String(ty), 'mouseup', '1']);
        return `Dragged from ${a.x},${a.y} to ${a.to_x},${a.to_y}.`;
      }
      case 'type': {
        const text = String(a.text ?? '');
        if (!text) throw new Error('type needs text.');
        if (platform === 'mac') await cliclick([`t:${text}`]);
        else await xdo(['type', '--delay', '15', '--', text]);
        return `Typed ${text.length} characters.`;
      }
      case 'key': {
        const combo = xdoKey(String(a.keys ?? a.text ?? ''));
        if (!combo) throw new Error('key needs keys, e.g. "Return", "ctrl+l".');
        if (platform === 'mac') {
          const parts = combo.split('+');
          const main = parts.pop()!;
          const mods = parts.map((m) => ({ ctrl: 'ctrl', alt: 'alt', shift: 'shift', super: 'cmd' } as Record<string, string>)[m]).filter(Boolean);
          const press = MAC_KEYS[main] ? `kp:${MAC_KEYS[main]}` : `t:${main}`;
          await cliclick([...(mods.length ? [`kd:${mods.join(',')}`] : []), press, ...(mods.length ? [`ku:${mods.join(',')}`] : [])]);
        } else {
          await xdo(['key', '--clearmodifiers', combo]);
        }
        return `Pressed ${combo}.`;
      }
      case 'scroll': {
        const dir = String(a.direction ?? 'down');
        const amount = Math.max(1, Math.min(30, Math.round(Number(a.amount) || 5)));
        if (platform === 'mac') throw new Error('Scrolling is not available on macOS here: use key "Page_Down"/"space" or drag the scroll bar.');
        const button = { up: '4', down: '5', left: '6', right: '7' }[dir] ?? '5';
        if (x !== undefined && y !== undefined) await xdo(['mousemove', '--sync', String(x), String(y)]);
        await xdo(['click', '--repeat', String(amount), '--delay', '40', button]);
        return `Scrolled ${dir} ${amount} steps.`;
      }
      case 'wait': {
        const secs = Math.max(0.5, Math.min(30, Number(a.seconds) || 2));
        await new Promise((r) => setTimeout(r, secs * 1000));
        return `Waited ${secs} s.`;
      }
      case 'open': {
        const target = String(a.target ?? a.text ?? '').trim();
        if (!target) throw new Error('open needs target: a web address, or "browser", "terminal" or "files".');
        if (platform === 'mac') {
          await sh(/^https?:\/\//.test(target) ? 'open "$1"' : 'open -a "$1"', [target === 'browser' ? 'Safari' : target === 'terminal' ? 'Terminal' : target === 'files' ? 'Finder' : target]);
          return `Opened ${target}.`;
        }
        const url = /^https?:\/\//i.test(target) ? target : target === 'browser' ? 'about:blank' : '';
        if (url || target === 'browser') {
          await sh('B=$(command -v chromium || command -v chromium-browser || command -v google-chrome || command -v firefox) || { echo "No web browser is installed." >&2; exit 3; }; '
            + 'case "$B" in *firefox*) setsid -f "$B" "$1" >/tmp/browser.log 2>&1;; '
            + '*) setsid -f "$B" --no-sandbox --disable-dev-shm-usage --no-first-run --no-default-browser-check --password-store=basic --user-data-dir="$HOME/.desktop-browser" --window-size="$2","$3" --window-position=0,0 "$1" >/tmp/browser.log 2>&1;; esac',
            [url || 'about:blank', String(width), String(height)]);
        } else if (target === 'terminal') {
          await sh('setsid -f xterm -geometry 120x36+40+40 >/dev/null 2>&1 || { echo "No terminal program is installed." >&2; exit 3; }');
        } else if (target === 'files') {
          await sh('setsid -f pcmanfm "$HOME" >/dev/null 2>&1 || setsid -f xterm -e "ls -la; bash" >/dev/null 2>&1');
        } else {
          throw new Error('open takes a web address (https://...) or one of: browser, terminal, files.');
        }
        await new Promise((r) => setTimeout(r, 2500));
        return `Opened ${target}.`;
      }
      default:
        throw new Error(`Unknown action "${action}".`);
    }
  };

  return {
    name: 'computer',
    description:
      `Use a computer desktop (${docker ? 'a private virtual desktop with a web browser' : platform === 'mac' ? 'this Mac' : 'this computer'}) like a person: `
      + 'look at the screen and use the mouse and keyboard. Every call returns a fresh screenshot; x/y are pixels on that screenshot. '
      + 'Start with action "screenshot" (or "open" to launch a browser at a web address). Prefer the keyboard for typing and shortcuts, '
      + 'wait after something loads, and take another screenshot before clicking if unsure. For plain web reading, the web tools are faster. '
      + 'Never type passwords or pay for anything unless the user gave them for this task.',
    parameters: {
      action: { type: 'string', description: 'What to do', required: true, enum: ['screenshot', 'click', 'double_click', 'right_click', 'middle_click', 'move', 'drag', 'type', 'key', 'scroll', 'wait', 'open'] },
      x: { type: 'number', description: 'Pixel from the left of the screenshot (click, move, drag start, scroll)' },
      y: { type: 'number', description: 'Pixel from the top of the screenshot' },
      to_x: { type: 'number', description: 'drag: where to let go' },
      to_y: { type: 'number', description: 'drag: where to let go' },
      text: { type: 'string', description: 'type: the text to type' },
      keys: { type: 'string', description: 'key: a key or combination, e.g. "Return", "Tab", "ctrl+l", "ctrl+shift+t"' },
      direction: { type: 'string', description: 'scroll direction', enum: ['up', 'down', 'left', 'right'] },
      amount: { type: 'number', description: 'scroll: steps (default 5)' },
      seconds: { type: 'number', description: 'wait: seconds (default 2)' },
      target: { type: 'string', description: 'open: a web address (https://...), or "browser", "terminal" or "files"' },
    },
    timeout: 90_000,
    async run(args) {
      let note: string;
      try {
        note = await act(args);
      } catch (err) {
        note = `Failed: ${(err as Error).message}`;
        if (/no desktop|Xvfb missing|needs cliclick/i.test(note)) return { error: note.replace(/^Failed: /, '') };
      }
      if (args.action !== 'screenshot' && args.action !== 'wait') await new Promise((r) => setTimeout(r, 700));
      try {
        const shot = await screenshot();
        return withImages({ done: note, screen: { width: shot.width, height: shot.height } }, [{ mimeType: 'image/jpeg', base64: shot.base64 }]);
      } catch (err) {
        return { done: note, error: `Could not take a screenshot: ${(err as Error).message}` };
      }
    },
  };
}

/** Width/height from a JPEG's SOF marker (no image library needed). */
function jpegSize(buf: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}
const jpegWidth = (b: Buffer) => jpegSize(b)?.width ?? 0;
const jpegHeight = (b: Buffer) => jpegSize(b)?.height ?? 0;
