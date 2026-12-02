// Recording in the person's own Chrome — for when the web app needs what
// only a real browser has: a password manager, other extensions, saved
// sign-ins.
//
// overapi launches the installed Chrome (or Brave, Edge, Chromium) on a
// profile of its own: Chrome refuses debugging on the everyday profile, and
// a separate one keeps overapi out of everything else the person does.
// Extensions installed there stay. DevTools talks over a pipe to the
// process overapi started — never a port, which anything on the Mac could
// connect to while the browser stays open — and the calls come through it
// into the same network tap as overapi's own window.

import { app } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { RecordedCall } from '../shared/recording';
import { createTap, ENABLE_NETWORK, type Tap } from './networkTap';
import { normalizeSite } from './browserRecorder';

const CANDIDATES: [string, string][] = [
  ['Chrome', 'Google Chrome.app/Contents/MacOS/Google Chrome'],
  ['Brave', 'Brave Browser.app/Contents/MacOS/Brave Browser'],
  ['Edge', 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  ['Chromium', 'Chromium.app/Contents/MacOS/Chromium'],
];

/// The first Chromium-family browser installed, if any.
export function findChrome(): { name: string; bin: string } | null {
  for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
    for (const [name, rel] of CANDIDATES) {
      const bin = path.join(dir, rel);
      if (fs.existsSync(bin)) return { name, bin };
    }
  }
  return null;
}

/// overapi's own profile in that browser — kept between recordings, so
/// extensions and sign-ins installed there stay. Its cookies are sessions:
/// this user's alone.
const profileDir = () => path.join(app.getPath('userData'), 'chrome-profile');

type Listener = (method: string, params: any, sessionId?: string) => void;

/// DevTools over the browser's pipe: commands with replies, events, flat
/// sessions. One per browser overapi started, shared by its recordings.
export class Cdp {
  private id = 0;
  private waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  private listeners = new Set<Listener>();
  private closers = new Set<() => void>();
  closed = false;
  constructor(private write: (message: string) => void) {}
  /// One message from the browser.
  feed(message: string): void {
    let m: any;
    try {
      m = JSON.parse(message);
    } catch {
      return;
    }
    if (m.id !== undefined) {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) w?.fail(new Error(m.error.message));
      else w?.ok(m.result);
    } else for (const l of [...this.listeners]) l(m.method, m.params, m.sessionId);
  }
  /// The pipe closed: the browser quit.
  end(): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiting.values()) w.fail(new Error('Chrome closed the connection.'));
    this.waiting.clear();
    for (const c of [...this.closers]) c();
  }
  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Chrome closed the connection.'));
    const id = ++this.id;
    return new Promise((ok, fail) => {
      this.waiting.set(id, { ok, fail });
      try {
        this.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (e) {
        this.waiting.delete(id);
        fail(e as Error);
      }
    });
  }
  on(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  onClose(fn: () => void): () => void {
    this.closers.add(fn);
    return () => this.closers.delete(fn);
  }
}

/// `--remote-debugging-pipe`: the browser reads commands on fd 3 and
/// writes on fd 4, each message ended by a NUL.
export function pipeCdp(child: ChildProcess): Cdp {
  const toChrome = child.stdio[3] as Writable;
  const fromChrome = child.stdio[4] as Readable;
  const cdp = new Cdp((m) => toChrome.write(`${m}\0`));
  let buf = '';
  fromChrome.setEncoding('utf8');
  fromChrome.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\0')) >= 0) {
      const m = buf.slice(0, i);
      buf = buf.slice(i + 1);
      cdp.feed(m);
    }
  });
  const end = () => cdp.end();
  fromChrome.on('close', end);
  fromChrome.on('error', end);
  toChrome.on('error', end);
  child.on('exit', end);
  child.on('error', end);
  return cdp;
}

/// The browser overapi started and holds the pipe to, while it runs.
let running: { cdp: Cdp; name: string } | null = null;

/// Launches the browser on overapi's profile — or uses the one already
/// started — and connects to it.
async function launch(): Promise<{ cdp: Cdp; name: string }> {
  if (running && !running.cdp.closed) return running;
  const found = findChrome();
  if (!found) throw new Error('No Chrome found — install Google Chrome (or Brave, Edge or Chromium), or record in overapi’s own window.');
  const dir = profileDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  // From versions that opened a debugging port.
  fs.rmSync(path.join(dir, 'DevToolsActivePort'), { force: true });
  const child = spawn(found.bin, [`--user-data-dir=${dir}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', 'about:blank'], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  });
  const cdp = pipeCdp(child);
  // The pipe answering is the browser we started answering — not one left
  // open on this profile, which takes the launch over and closes the pipe.
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      cdp.send('Browser.getVersion'),
      new Promise((_r, fail) => (timer = setTimeout(() => fail(new Error('timeout')), 15_000))),
    ]);
  } catch {
    try {
      child.kill();
    } catch {
      /* gone */
    }
    cdp.end();
    throw new Error(`${found.name} didn’t answer overapi. If it’s already open on overapi’s profile from before, quit it and try again.`);
  } finally {
    clearTimeout(timer);
  }
  const live = { cdp, name: found.name };
  running = live;
  cdp.onClose(() => {
    if (running === live) running = null;
  });
  return live;
}

/// Cookies overapi's Chrome profile holds for a URL, HttpOnly ones
/// included — while the Chrome overapi started is running, recording or not.
export async function chromeCookies(url: string): Promise<{ name: string; value: string }[]> {
  const live = running && !running.cdp.closed ? running : null;
  if (!live) throw new Error('Chrome isn’t running on overapi’s profile. Use “Sign in again” to open it, sign in, then close the tab.');
  const { cookies } = await live.cdp.send<{ cookies: { name: string; value: string; domain: string; path: string }[] }>('Storage.getCookies');
  const u = new URL(url);
  return cookies
    .filter((c) => (c.domain.startsWith('.') ? u.hostname === c.domain.slice(1) || u.hostname.endsWith(c.domain) : u.hostname === c.domain))
    .filter((c) => pathMatches(u.pathname, c.path || '/'))
    .map((c) => ({ name: c.name, value: c.value }));
}

export interface ChromeRecorder {
  site: string;
  name: string;
  /// Cookies the browser holds for a URL, HttpOnly ones included.
  cookies(url: string): Promise<{ name: string; value: string }[]>;
  focus(): void;
  /// Stops recording; the browser stays open.
  stop(): void;
  /// Stops and quits the browser.
  quit(): void;
}

export async function startChromeRecorder(opts: { site: string; onCall: (c: RecordedCall) => void; onClosed: () => void; record?: boolean }): Promise<ChromeRecorder> {
  const site = normalizeSite(opts.site);
  const record = opts.record !== false;
  const { cdp, name } = await launch();
  let stopped = false;
  const taps = new Map<string, Tap>();
  /// Pages (tabs) open on this profile: when the last closes, it's done.
  const pages = new Set<string>();
  let closed = false;
  const done = () => {
    if (closed) return;
    closed = true;
    for (const t of taps.values()) t.stop();
    off();
    offClose();
    // The browser stays; this recording lets go of its tabs.
    void cdp.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => undefined);
    for (const s of primary.values()) void cdp.send('Target.detachFromTarget', { sessionId: s }).catch(() => undefined);
    opts.onClosed();
  };
  const offClose = cdp.onClose(done);

  /// One listener per tab: auto-attach and an explicit attach can both
  /// hand us a session for the same tab, and two would record each call twice.
  const primary = new Map<string, string>();
  const claim = (targetId: string, sessionId: string): string => {
    const have = primary.get(targetId);
    if (have && have !== sessionId) {
      void cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
      return have;
    }
    primary.set(targetId, sessionId);
    void watch(sessionId);
    return sessionId;
  };
  const watch = async (sessionId: string) => {
    if (!record || taps.has(sessionId)) return;
    const tap = createTap((m, p) => cdp.send(m, p, sessionId), (c) => !stopped && opts.onCall(c));
    taps.set(sessionId, tap);
    await cdp.send(...ENABLE_NETWORK, sessionId).catch(() => undefined);
  };
  const off = cdp.on((method, params, sessionId) => {
    if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'page') {
      pages.add(params.targetInfo.targetId);
      claim(params.targetInfo.targetId, params.sessionId);
    } else if (method === 'Target.targetDestroyed') {
      if (pages.delete(params.targetId) && pages.size === 0) done();
    } else if (sessionId) taps.get(sessionId)?.handle(method, params);
  });
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  // New tabs and windows are attached as they open.
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });

  // One tab for the site: a blank one if the launch made it, else a new one.
  const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string; url: string; attached: boolean }[] }>('Target.getTargets');
  for (const t of targetInfos) if (t.type === 'page') pages.add(t.targetId);
  const blank = targetInfos.find((t) => t.type === 'page' && t.url === 'about:blank');
  const targetId = blank?.targetId ?? (await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', newWindow: true })).targetId;
  pages.add(targetId);
  const sessionId = primary.get(targetId) ?? claim(targetId, (await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })).sessionId);
  await cdp.send(...ENABLE_NETWORK, sessionId).catch(() => undefined);
  await cdp.send('Page.navigate', { url: site }, sessionId).catch(() => undefined);
  await cdp.send('Target.activateTarget', { targetId }).catch(() => undefined);

  return {
    site,
    name,
    cookies: (url) => chromeCookies(url),
    focus: () => void cdp.send('Target.activateTarget', { targetId }).catch(() => undefined),
    stop: () => {
      if (stopped) return;
      stopped = true;
      done();
    },
    quit: () => {
      stopped = true;
      void cdp.send('Browser.close').catch(() => undefined);
      done();
    },
  };
}

/// A cookie's path covers a request path only on a whole segment (RFC 6265
/// §5.1.4): /api covers /api and /api/orders, not /apix.
function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}
