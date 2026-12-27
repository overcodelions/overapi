// fetch, except that a server on this machine may use a self-signed
// certificate — the norm for a dev server on https://localhost. Anywhere
// else, certificates are checked as usual: this never applies off-machine.

import https from 'node:https';
import { publicFetch, publicOnly, refuseLiteral, socketGuard } from './publicOnly';

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)$/i;

export function isLocalHttps(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && LOCAL.test(u.hostname);
  } catch {
    return false;
  }
}

export const localFetch: typeof fetch = (input, init) => {
  // Public addresses only: every request is checked where it connects.
  if (publicOnly()) return publicFetch(input, init);
  const url = String(input instanceof Request ? input.url : input);
  if (!isLocalHttps(url)) return fetch(input, init);
  return nodeFetch({ rejectUnauthorized: false })(input, init);
};

/// The most of a response body overapi reads (http.ts reads no further).
export const BODY_CAP = 20_000_000;

/// TLS options for one request: a client certificate (mutual TLS), extra
/// CAs, or — on this machine only — a self-signed server.
export type TlsOptions = Pick<https.RequestOptions, 'cert' | 'key' | 'pfx' | 'ca' | 'passphrase' | 'rejectUnauthorized'>;

/// fetch over node's https, for what fetch can't do: present a client
/// certificate, or trust a local self-signed one. Redirects are not
/// followed — the 3xx comes back as it is.
export const nodeFetch =
  (tls: TlsOptions): typeof fetch =>
  (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    return new Promise<Response>((resolve, reject) => {
      if (publicOnly()) refuseLiteral(new URL(url));
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      // A client certificate gets its own connection: a pooled one may have
      // been opened with other credentials (another passphrase, a cert since
      // replaced), and would be reused without asking.
      const own = !!(tls.cert || tls.key || tls.pfx);
      const req = https.request(url, { method: init?.method ?? 'GET', headers, ...tls, ...(own ? { agent: false } : {}), ...socketGuard(), signal: init?.signal ?? undefined }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) for (const x of Array.isArray(v) ? v : [v]) h.append(k, x);
          const status = res.statusCode ?? 0;
          const empty = status === 204 || status === 304 || (init?.method ?? 'GET').toUpperCase() === 'HEAD';
          resolve(new Response(empty ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage ?? '', headers: h }));
        };
        // One byte past the cap is kept, so the reader can tell it was cut.
        res.on('data', (c: Buffer) => {
          if (settled) return;
          chunks.push(c.subarray(0, BODY_CAP + 1 - size));
          size += c.byteLength;
          if (size > BODY_CAP) {
            finish();
            res.destroy();
          }
        });
        res.on('error', (e) => (settled ? undefined : reject(e)));
        res.on('end', finish);
      });
      req.on('error', reject);
      if (init?.body !== undefined && init?.body !== null) req.write(typeof init.body === 'string' ? init.body : Buffer.from(init.body as Uint8Array));
      req.end();
    });
  };
