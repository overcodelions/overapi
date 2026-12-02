import { describe, expect, it, vi } from 'vitest';

// The recording window with Electron faked just enough to reach its
// request hook: whatever else the window asks of Electron answers with
// a harmless stub.
type Hook = (details: Record<string, unknown>, cb: (r: { cancel?: boolean }) => void) => void;
let hook: Hook | null = null;

function stub(over: Record<string, unknown> = {}): unknown {
  const fn = () => undefined;
  return new Proxy(fn, {
    get: (_t, k) => {
      if (k in over) return over[k as string];
      if (k === 'then') return undefined;
      return stub();
    },
    apply: () => stub(),
  });
}

const webContents = stub({
  id: 1,
  isDestroyed: () => false,
  loadURL: async () => undefined,
  getUserAgent: () => 'Mozilla/5.0',
  session: stub({ webRequest: stub({ onBeforeRequest: (fn: Hook | null) => (hook = fn) }) }),
  debugger: stub({ sendCommand: async () => ({}), isAttached: () => true }),
});

vi.mock('electron', () => ({
  BaseWindow: class {
    contentView = stub();
    on = () => undefined;
    getContentBounds = () => ({ width: 1, height: 1 });
    isDestroyed = () => false;
  },
  WebContentsView: class {
    webContents = webContents;
    setBounds = () => undefined;
  },
  session: { fromPartition: () => stub() },
}));

const { startBrowserRecorder } = await import('./browserRecorder');

const ask = (d: Record<string, unknown>) => new Promise<{ cancel?: boolean }>((r) => hook!(d, r));

describe('the read-only guard covers the whole session', () => {
  it('stops a popup or service worker POST while exploring, and lets it go otherwise', async () => {
    const rec = await startBrowserRecorder({ site: 'https://app.acme.example', label: 'Acme', onCall: () => undefined, onClosed: () => undefined });
    expect(hook).toBeTruthy();
    const blocked: string[] = [];
    // Not exploring: the popup is the person's own.
    expect(await ask({ webContentsId: 99, method: 'POST', url: 'https://app.acme.example/api/orders' })).toEqual({});
    await rec.guard({ safeSearch: false, onBlocked: (m, u) => blocked.push(`${m} ${u}`), onFlood: () => undefined });
    // A popup, and a service worker (no webContents at all).
    expect(await ask({ webContentsId: 99, method: 'POST', url: 'https://app.acme.example/api/orders' })).toEqual({ cancel: true });
    expect(await ask({ method: 'DELETE', url: 'https://app.acme.example/api/orders/1' })).toEqual({ cancel: true });
    expect(await ask({ webContentsId: 99, method: 'GET', url: 'https://app.acme.example/api/orders' })).toEqual({});
    // The page itself, as before.
    expect(await ask({ webContentsId: 1, method: 'POST', url: 'https://app.acme.example/api/orders' })).toEqual({ cancel: true });
    expect(blocked).toEqual(['POST https://app.acme.example/api/orders', 'DELETE https://app.acme.example/api/orders/1', 'POST https://app.acme.example/api/orders']);
  });
});
