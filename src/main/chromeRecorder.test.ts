import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overapi-chrome-'));
vi.mock('electron', () => ({ app: { getPath: () => root }, BaseWindow: class {}, WebContentsView: class {}, session: {} }));
const spawn = vi.fn();
vi.mock('node:child_process', () => ({ spawn: (...a: unknown[]) => spawn(...a) }));

const { findChrome, chromeCookies, startChromeRecorder } = await import('./chromeRecorder');

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('findChrome', () => {
  afterEach(() => vi.restoreAllMocks());

  it('finds the first Chromium-family browser, /Applications before ~/Applications', () => {
    const present = new Set([path.join(os.homedir(), 'Applications', 'Google Chrome.app/Contents/MacOS/Google Chrome'), '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser']);
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => present.has(String(p)));
    expect(findChrome()).toEqual({ name: 'Brave', bin: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' });
  });

  it('prefers Chrome, then Brave, Edge, Chromium', () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => /Microsoft Edge|Chromium|Google Chrome/.test(String(p)));
    expect(findChrome()?.name).toBe('Chrome');
  });

  it('looks in ~/Applications too', () => {
    const bin = path.join(os.homedir(), 'Applications', 'Chromium.app/Contents/MacOS/Chromium');
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => String(p) === bin);
    expect(findChrome()).toEqual({ name: 'Chromium', bin });
  });

  it('is null with none installed', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    expect(findChrome()).toBeNull();
  });
});

// ---- Chrome over a fake DevTools pipe ------------------------------------------------

type Cookie = { name: string; value: string; domain: string; path: string };
let cookies: Cookie[] = [];
let answerError: string | null = null;

/// A browser on --remote-debugging-pipe: reads NUL-ended commands on fd 3,
/// answers on fd 4.
class FakeChrome extends EventEmitter {
  sent: { id: number; method: string; params?: Record<string, unknown> }[] = [];
  toChrome = new PassThrough();
  fromChrome = new PassThrough();
  stdio: unknown[] = [null, null, null, this.toChrome, this.fromChrome];
  killed = false;
  constructor(public args: string[], public silent = false) {
    super();
    let buf = '';
    this.toChrome.setEncoding('utf8');
    this.toChrome.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\0')) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        this.sent.push(m);
        if (!this.silent) this.answer(m);
      }
    });
  }
  answer(m: { id: number; method: string }) {
    const result: Record<string, unknown> =
      m.method === 'Target.getTargets'
        ? { targetInfos: [{ targetId: 't1', type: 'page', url: 'about:blank', attached: false }] }
        : m.method === 'Target.attachToTarget'
          ? { sessionId: 's1' }
          : m.method === 'Storage.getCookies'
            ? { cookies }
            : {};
    const reply = answerError && m.method === 'Storage.getCookies' ? { id: m.id, error: { message: answerError } } : { id: m.id, result };
    // Split across writes, as a pipe may.
    const text = `${JSON.stringify(reply)}\0`;
    this.fromChrome.write(text.slice(0, 5));
    this.fromChrome.write(text.slice(5));
  }
  quit() {
    this.fromChrome.end();
    this.fromChrome.destroy();
    this.emit('exit', 0);
  }
  kill() {
    this.killed = true;
    this.quit();
  }
}

const BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
let chromes: FakeChrome[] = [];

describe('Chrome over the DevTools pipe', () => {
  beforeEach(() => {
    chromes = [];
    answerError = null;
    cookies = [
      { name: 'host', value: '1', domain: 'app.acme.example', path: '/' },
      { name: 'dot', value: '2', domain: '.acme.example', path: '/' },
      { name: 'api', value: '3', domain: 'app.acme.example', path: '/api' },
      { name: 'other', value: '4', domain: 'other.example', path: '/' },
      { name: 'sub', value: '5', domain: 'deep.app.acme.example', path: '/' },
      { name: 'nopath', value: '6', domain: 'app.acme.example', path: '' },
      { name: 'evil', value: '7', domain: '.evilacme.example', path: '/' },
    ];
    const real = fs.existsSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => String(p) === BIN || real(p));
    spawn.mockReset();
    spawn.mockImplementation((_bin: string, args: string[]) => {
      const c = new FakeChrome(args);
      chromes.push(c);
      return c;
    });
  });
  afterEach(() => {
    for (const c of chromes) c.quit();
    vi.restoreAllMocks();
  });

  const start = async () => {
    const closed = vi.fn();
    const rec = await startChromeRecorder({ site: 'https://app.acme.example', onCall: () => undefined, onClosed: closed });
    return { rec, closed, chrome: chromes.at(-1)! };
  };

  it('launches on a pipe, never a debugging port, with a profile only this user can open', async () => {
    const { chrome } = await start();
    const [bin, args, opts] = spawn.mock.calls[0];
    expect(bin).toBe(BIN);
    expect(args).toContain('--remote-debugging-pipe');
    expect(args.join(' ')).not.toContain('--remote-debugging-port');
    expect(opts.stdio).toEqual(['ignore', 'ignore', 'ignore', 'pipe', 'pipe']);
    const dir = path.join(root, 'chrome-profile');
    expect(args).toContain(`--user-data-dir=${dir}`);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(chrome.sent[0].method).toBe('Browser.getVersion');
    expect(chrome.sent.map((m) => m.method)).toContain('Page.navigate');
  });

  it('reads cookies from the Chrome it started, after recording stops, and keeps those for the URL’s host and path', async () => {
    const { rec, closed } = await start();
    rec.stop();
    expect(closed).toHaveBeenCalled();
    const list = await chromeCookies('https://app.acme.example/api/teams');
    expect(list).toEqual([
      { name: 'host', value: '1' },
      { name: 'dot', value: '2' },
      { name: 'api', value: '3' },
      { name: 'nopath', value: '6' },
    ]);
    expect((await chromeCookies('https://acme.example/teams')).map((c) => c.name)).toEqual(['dot']);
    // RFC 6265 §5.1.4: /api covers /api/…, not /apix.
    expect((await chromeCookies('https://app.acme.example/apix')).map((c) => c.name)).not.toContain('api');
    // One browser, reused by the next recording.
    await start();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('passes on a protocol error', async () => {
    await start();
    answerError = 'Storage domain not available';
    await expect(chromeCookies('https://app.acme.example/')).rejects.toThrow('Storage domain not available');
  });

  it('says Chrome is not running once the browser it started has quit', async () => {
    const { rec, chrome } = await start();
    rec.quit();
    await new Promise((r) => setTimeout(r, 0));
    expect(chrome.sent.map((m) => m.method)).toContain('Browser.close');
    chrome.quit();
    await expect(chromeCookies('https://app.acme.example/')).rejects.toThrow('Chrome isn’t running on overapi’s profile.');
  });

  it('does not trust a browser that never answers on the pipe (one already open on the profile)', async () => {
    vi.useFakeTimers();
    spawn.mockImplementation((_bin: string, args: string[]) => {
      const c = new FakeChrome(args, true);
      chromes.push(c);
      return c;
    });
    const p = startChromeRecorder({ site: 'https://app.acme.example', onCall: () => undefined, onClosed: () => undefined });
    const caught = p.catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(15_001);
    vi.useRealTimers();
    expect(String(await caught)).toContain('didn’t answer overapi');
    expect(chromes[0].killed).toBe(true);
  });
});
