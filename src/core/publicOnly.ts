// Public addresses only, when asked (OVERAPI_PUBLIC_ONLY=1). A host that
// runs overapi for others (a service that serves many people's projects)
// must not let a project reach that host's own network: a cloud's
// metadata address, a database next door, this machine.
//
// Checking a name once, before starting, isn't enough: overapi stays up
// and looks the name up again for every request, and a name can point
// somewhere else the second time. So the check is made where the socket
// is opened: the name is looked up, every address it gives must be a
// public one, and the connection goes to the very address that was
// checked. Redirects are each a new request, so each is checked too.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const PUBLIC_ONLY_SETTING = 'OVERAPI_PUBLIC_ONLY';

/// Whether this process may only reach public addresses.
export function publicOnly(): boolean {
  return process.env[PUBLIC_ONLY_SETTING] === '1';
}

export class NotPublicError extends Error {
  code = 'ENOTPUBLIC';
  constructor(host: string) {
    super(`${host} isn't a public address, and this overapi may only reach public ones`);
  }
}

function v4(address: string): number[] | null {
  if (!net.isIPv4(address)) return null;
  return address.split('.').map(Number);
}

function v4Public(b: number[]): boolean {
  const [a, c] = [b[0], b[1]];
  if (a === 0 || a === 10 || a === 127) return false; // this network, private, loopback
  if (a === 100 && c >= 64 && c <= 127) return false; // shared address space (CGNAT)
  if (a === 169 && c === 254) return false; // link-local, cloud metadata
  if (a === 172 && c >= 16 && c <= 31) return false; // private
  if (a === 192 && c === 168) return false; // private
  if (a === 192 && c === 0 && (b[2] === 0 || b[2] === 2)) return false; // protocol assignments, documentation
  if (a === 192 && c === 88 && b[2] === 99) return false; // 6to4 relay
  if (a === 198 && (c === 18 || c === 19)) return false; // benchmarking
  if (a === 198 && c === 51 && b[2] === 100) return false; // documentation
  if (a === 203 && c === 0 && b[2] === 113) return false; // documentation
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/// The eight 16-bit groups of an IPv6 address, or null.
function v6(address: string): number[] | null {
  const plain = address.split('%')[0];
  if (!net.isIPv6(plain)) return null;
  let text = plain.toLowerCase();
  // A dotted IPv4 tail (::ffff:10.0.0.1) as two groups.
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const b = tail[1].split('.').map(Number);
    text = text.slice(0, -tail[1].length) + `${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const [head, rest] = text.includes('::') ? text.split('::') : [text, undefined];
  const left = head ? head.split(':') : [];
  const right = rest === undefined ? [] : rest ? rest.split(':') : [];
  const fill = rest === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array(fill).fill('0'), ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

/// True only for an address on the public internet. Anything else is
/// refused: loopback, private, link-local, shared (CGNAT), unique-local,
/// multicast, unspecified, documentation and reserved ranges, and the
/// IPv6 forms that carry an IPv4 address inside (mapped, compatible,
/// NAT64, 6to4, Teredo), whatever that address is.
export function isPublicAddress(address: string): boolean {
  const four = v4(address);
  if (four) return v4Public(four);
  const g = v6(address);
  if (!g) return false;
  // ::ffff:a.b.c.d (mapped): judged as the IPv4 address it is.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return v4Public([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]);
  // Only global unicast (2000::/3) can be public.
  if ((g[0] & 0xe000) !== 0x2000) return false;
  if (g[0] === 0x2001 && g[1] < 0x200) return false; // 2001::/23: Teredo, benchmarking, ORCHID and the like
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false; // documentation
  if (g[0] === 0x2002) return false; // 6to4
  if (g[0] === 0x3fff && g[1] < 0x1000) return false; // documentation
  return true;
}

type LookupOne = (err: NodeJS.ErrnoException | null, address: string, family: number) => void;
type LookupAll = (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void;

/// A `lookup` for node's sockets: every address a name gives must be
/// public (which of several is used is down to luck), and only those
/// checked are handed back to connect to.
export function checkedLookup(hostname: string, options: dns.LookupOptions | number | undefined, callback: LookupOne | LookupAll): void {
  const opts: dns.LookupOptions = typeof options === 'number' ? { family: options } : { ...(options ?? {}) };
  const wantsAll = opts.all === true;
  dns.lookup(hostname, { ...opts, all: true }, (err, found) => {
    if (err) return (callback as LookupOne)(err, '', 0);
    if (!found.length || !found.every((a) => isPublicAddress(a.address))) return (callback as LookupOne)(new NotPublicError(hostname), '', 0);
    if (wantsAll) return (callback as LookupAll)(null, found);
    (callback as LookupOne)(null, found[0].address, found[0].family);
  });
}

/// Refuse an address written as a number: node's sockets connect to one
/// of those without any lookup, so `checkedLookup` never sees it.
export function refuseLiteral(url: URL): void {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) throw new NotPublicError(host);
}

/// What to add to node's http/https request options so the connection is
/// checked: nothing when this process isn't public-only.
export function socketGuard(): { lookup?: typeof checkedLookup } {
  return publicOnly() ? { lookup: checkedLookup } : {};
}

const MAX_HOPS = 20;
/// The most of a body read (as `BODY_CAP` in localFetch.ts).
const MOST_BYTES = 20_000_000;

/// fetch over node's http/https, connecting only to checked public
/// addresses. Bodies are strings or bytes, as overapi sends them.
export const publicFetch: typeof fetch = async (input, init) => {
  const request = input instanceof Request ? input : undefined;
  let url = new URL(request ? request.url : String(input));
  let method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  new Headers(init?.headers ?? request?.headers).forEach((v, k) => (headers[k] = v));
  let body: string | Uint8Array | undefined;
  const given = init?.body ?? (request && request.body ? new Uint8Array(await request.arrayBuffer()) : undefined);
  if (typeof given === 'string') body = given;
  else if (given instanceof URLSearchParams) body = given.toString();
  else if (given instanceof ArrayBuffer) body = new Uint8Array(given);
  else if (ArrayBuffer.isView(given)) body = new Uint8Array(given.buffer, given.byteOffset, given.byteLength);
  else if (given !== undefined && given !== null) body = new Uint8Array(await new Response(given as BodyInit).arrayBuffer());
  const follow = (init?.redirect ?? request?.redirect ?? 'follow') === 'follow';
  for (let hop = 0; ; hop++) {
    const res = await once(url, method, headers, body, init?.signal ?? request?.signal ?? undefined);
    const loc = res.status >= 300 && res.status < 400 && res.status !== 304 ? res.headers.get('location') : null;
    if (!follow || !loc) return res;
    if (hop >= MAX_HOPS) throw new TypeError('fetch failed: too many redirects');
    const next = new URL(loc, url);
    if (next.origin !== url.origin) {
      delete headers.authorization;
      delete headers.cookie;
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      if (method !== 'HEAD') method = 'GET';
      body = undefined;
      delete headers['content-type'];
      delete headers['content-length'];
    }
    url = next;
  }
};

function once(url: URL, method: string, headers: Record<string, string>, body: string | Uint8Array | undefined, signal: AbortSignal | undefined): Promise<Response> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.reject(new TypeError(`fetch failed: ${url.protocol} isn't http or https`));
  refuseLiteral(url);
  const send = url.protocol === 'https:' ? https.request : http.request;
  return new Promise<Response>((resolve, reject) => {
    const req = send(url, { method, headers, lookup: checkedLookup, signal }, (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) for (const x of Array.isArray(v) ? v : [v]) h.append(k, x);
      const status = res.statusCode ?? 0;
      const empty = status === 204 || status === 304 || method === 'HEAD';
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve(new Response(empty ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage ?? '', headers: h }));
      };
      // One byte past the cap is kept, so a reader can tell it was cut.
      res.on('data', (c: Buffer) => {
        if (settled) return;
        chunks.push(c.subarray(0, MOST_BYTES + 1 - size));
        size += c.byteLength;
        if (size > MOST_BYTES) {
          finish();
          res.destroy();
        }
      });
      res.on('error', (e) => (settled ? undefined : reject(e)));
      res.on('end', finish);
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : Buffer.from(body));
    req.end();
  });
}

/// For a process that may only reach public addresses: every fetch in it
/// (overapi's own and any library's) goes through `publicFetch`, and
/// node's shared http/https agents look names up the checked way.
/// Nothing changes when the setting is off.
export function installPublicOnly(): void {
  if (!publicOnly()) return;
  globalThis.fetch = publicFetch;
  http.globalAgent = new http.Agent({ keepAlive: true, lookup: checkedLookup } as http.AgentOptions);
  https.globalAgent = new https.Agent({ keepAlive: true, lookup: checkedLookup } as https.AgentOptions);
}
