// One tool call as one HTTP request. Building is pure and separate from
// sending so it can be tested and shown ("this is what will go out")
// without a network.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RESPONSE_LIMIT, fillTemplate, fillVars, hostVars, movesHost, type EnvDef, type ParamDef, type ToolDef } from '../shared/project';
import type { VarSource } from './vars';
import { BODY_CAP, isLocalHttps, localFetch, nodeFetch } from './localFetch';
import { oauthKey } from './oauth';
import { commandKey } from './commandToken';
import { buildEnvelope, readEnvelope, readXml } from '../shared/soap';

export interface BuiltRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  /// Values to scrub from anything shown or returned: the secrets this
  /// request carries.
  secrets: string[];
  /// multipart/form-data: the fields and files, encoded when sent.
  parts?: Part[];
  /// A GraphQL operation: errors in a 200 answer count as failure.
  graphql?: boolean;
  /// A client certificate to present, and CAs to trust: file paths.
  tls?: { cert?: string; key?: string; pfx?: string; ca?: string; passphrase?: string };
}

/// One multipart field: text, or a file — from a path (only when the
/// person sends it), or its content.
export interface Part {
  name: string;
  value?: string;
  file?: { filename: string; path?: string; base64?: string; contentType?: string };
}

/// A body param that takes a file.
export const isFileParam = (p: ParamDef) => p.schema.format === 'binary' || p.schema.type === 'file';

const home = (p: string) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

/// A file argument as a part. `@/path` reads that file — for the person
/// only: an agent pointing overapi at files on this machine would be a way
/// to send them anywhere. Agents send `{ base64, filename }`, or text.
function fileFrom(v: unknown, name: string, paths: FileRule, defaulted: boolean): Part['file'] {
  if (typeof v === 'string' && v.startsWith('@')) {
    const file = home(v.slice(1).trim());
    if (!paths) throw new ArgumentError(`${name} is a file. Send its content as { "base64": "…", "filename": "…" } — overapi doesn't read files from this machine for agents.`);
    // A path the project brought (a saved value, a default) isn't one the
    // person chose: they pick it again.
    if (defaulted || (typeof paths === 'function' && !paths(file))) throw new ArgumentError(`Choose the file for ${name} again — overapi only sends files you picked yourself.`);
    return { filename: path.basename(file), path: file };
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const base64 = typeof o.base64 === 'string' ? o.base64 : Buffer.from(String(o.content ?? '')).toString('base64');
    return { filename: String(o.filename ?? name), base64, contentType: typeof o.contentType === 'string' ? o.contentType : undefined };
  }
  return { filename: name, base64: Buffer.from(String(v)).toString('base64') };
}

export class ArgumentError extends Error {}

/// A sign-in borrowed from another API: what it would send.
export interface Borrowed {
  headers: Record<string, string>;
  query: Record<string, string>;
  secrets: string[];
  from: string;
}
export const viaKey = (env: string) => `__via:${env}`;

/// `runtime`: values kept from earlier responses ({{token}} after a login),
/// filled into the URL, headers and string arguments.
/// Which `@/path` file arguments may be read: none (an agent's call), the
/// ones the person picked (a function), or any (tests, the CLI).
export type FileRule = boolean | ((path: string) => boolean) | undefined;

/// `files`: file arguments may name a path on this machine (`@/path`) —
/// the app's Send, never an agent's call. `argSecrets: false`: ${SECRET}
/// in the arguments stays as written — an agent's own arguments, which
/// could otherwise copy any secret into what it sends.
export function buildRequest(
  tool: ToolDef,
  env: EnvDef,
  rawArgs: Record<string, unknown>,
  vars: VarSource,
  runtime?: Record<string, string>,
  opts: { files?: FileRule; argSecrets?: boolean } = {},
): BuiltRequest {
  const secrets: string[] = [];
  const secret = (name: string) => {
    const value = vars(name) ?? '';
    if (value) secrets.push(value);
    return value;
  };
  // String values may hold {{kept}} values and ${SECRETS} (a login's
  // password) — filled here in one pass, and the secrets scrubbed from what
  // is shown. A {{value}} that reads `${…}` stays as written.
  const fillArg = (v: string) => fillTemplate(v, env, runtime, opts.argSecrets === false ? undefined : secret);
  const args: Record<string, unknown> = Object.fromEntries(Object.entries(rawArgs).map(([k, v]) => [k, typeof v === 'string' && (v.includes('{{') || v.includes('${')) ? fillArg(v) : v]));
  // An argument left out takes its default (a shared value moved to the environment).
  const defaulted = new Set<string>();
  for (const p of tool.params)
    if ((args[p.name] === undefined || args[p.name] === '') && p.schema.default !== undefined) {
      args[p.name] = p.schema.default;
      defaulted.add(p.name);
    }
  const missing = tool.params.filter((p) => p.required && (args[p.name] === undefined || args[p.name] === null || args[p.name] === ''));
  if (missing.length) throw new ArgumentError(`Missing required argument${missing.length === 1 ? '' : 's'}: ${missing.map((p) => p.name).join(', ')}.`);

  let path = tool.path;
  for (const p of tool.params.filter((x) => x.in === 'path')) {
    const v = String(args[p.name]);
    // `.` and `..` are path steps once in the URL, %2E or not: /orders/.. is /.
    if (/^\.{1,2}$/.test(v)) throw new ArgumentError(`${p.name} can't be "${v}".`);
    path = path.replaceAll(`{${p.name}}`, encodeURIComponent(v));
  }
  if (!env.baseUrl) throw new ArgumentError(`The "${env.name}" environment has no base URL.`);
  // A value in the host part may only be a host: never `@evil.example`.
  for (const name of hostVars(env.baseUrl)) {
    const v = runtime?.[name] ?? env.vars?.[name];
    if (v !== undefined && movesHost(v)) throw new ArgumentError(`{{${name}}} can't be filled into the "${env.name}" base URL's host: it would send the request somewhere else.`);
  }
  const base = fillVars(env.baseUrl, env, runtime).replace(/\/+$/, '');
  path = fillVars(path, env, runtime);
  let url: URL;
  try {
    url = new URL(base + (path.startsWith('/') ? path : `/${path}`));
  } catch {
    throw new ArgumentError(`"${base}" is not a usable base URL. Check the "${env.name}" environment${/\{\{/.test(base) ? ' — a {{variable}} in it has no value' : ''}.`);
  }

  for (const p of tool.params.filter((x) => x.in === 'query')) {
    const v = args[p.name];
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) for (const item of v) url.searchParams.append(p.name, scalar(item));
    else url.searchParams.set(p.name, scalar(v));
  }

  const headers: Record<string, string> = { accept: 'application/json, */*;q=0.5', 'user-agent': 'overapi' };
  const fillHeader = (v: string) => fillTemplate(v, env, runtime, secret);
  // The environment's headers, then this request's own on top.
  for (const [k, v] of Object.entries(env.headers ?? {})) headers[k.toLowerCase()] = fillHeader(v);
  for (const [k, v] of Object.entries(tool.headers ?? {})) headers[k.toLowerCase()] = fillHeader(v);
  for (const p of tool.params.filter((x) => x.in === 'header')) {
    const v = args[p.name];
    if (v !== undefined && v !== null && v !== '') headers[p.name.toLowerCase()] = scalar(v);
  }

  // A request's own sign-in wins over its environment's.
  const auth = tool.auth ?? env.auth;
  if (auth.type === 'bearer') {
    const token = vars(auth.tokenVar);
    if (token) {
      headers.authorization = `Bearer ${token}`;
      secrets.push(token);
    }
  } else if (auth.type === 'apiKey') {
    const key = vars(auth.valueVar);
    if (key) {
      if (auth.in === 'header') headers[auth.name.toLowerCase()] = key;
      else url.searchParams.set(auth.name, key);
      secrets.push(key);
    }
  } else if (auth.type === 'via') {
    // Another API's sign-in, worked out before this request (flow.ts):
    // the headers (and query values) it would send.
    const raw = runtime?.[viaKey(env.name)];
    if (raw) {
      const b = JSON.parse(raw) as Borrowed;
      for (const [k, v] of Object.entries(b.headers)) headers[k.toLowerCase()] = v;
      for (const [k, v] of Object.entries(b.query)) url.searchParams.set(k, v);
      secrets.push(...b.secrets);
    }
  } else if (auth.type === 'login') {
    // The token the sign-in request answered with (src/core/flow.ts). Not
    // there yet: the request goes without, and the caller signs in.
    const token = runtime?.[`__login:${env.name}`];
    if (token) {
      if (auth.sendAs === 'bearer') headers.authorization = `Bearer ${token}`;
      else if (auth.sendAs === 'header') headers[(auth.name || 'X-Auth-Token').toLowerCase()] = token;
      else if (auth.sendAs === 'query') url.searchParams.set(auth.name || 'token', token);
      else headers.cookie = `${auth.name || 'session'}=${token}`;
      secrets.push(token);
    }
  } else if (auth.type === 'oauth2') {
    // The access token got before this request (flow.ts / oauth.ts).
    const token = runtime?.[oauthKey(env.name)];
    if (token) {
      headers.authorization = `Bearer ${token}`;
      secrets.push(token);
    }
  } else if (auth.type === 'command') {
    // Printed by the command before this request (commandToken.ts).
    const token = runtime?.[commandKey(env.name)];
    if (token) {
      if (auth.sendAs === 'header') headers[(auth.name || 'X-Auth-Token').toLowerCase()] = token;
      else headers.authorization = `Bearer ${token}`;
      secrets.push(token);
    }
  } else if (auth.type === 'basic') {
    const user = vars(auth.userVar) ?? '';
    const pass = vars(auth.passVar) ?? '';
    if (user || pass) {
      const encoded = Buffer.from(`${user}:${pass}`).toString('base64');
      headers.authorization = `Basic ${encoded}`;
      secrets.push(encoded);
      if (pass) secrets.push(pass);
    }
  }

  let body: string | undefined;
  let parts: Part[] | undefined;
  const bodyParams = tool.params.filter((x) => x.in === 'body');
  if (tool.bodyMode === 'soap' && tool.soap) {
    const values: Record<string, unknown> = {};
    for (const p of bodyParams) if (args[p.name] !== undefined) values[p.name] = args[p.name];
    let security: { user: string; password: string } | undefined;
    if (auth.type === 'wsse') {
      const user = vars(auth.userVar) ?? '';
      const password = vars(auth.passVar) ?? '';
      if (user || password) {
        security = { user, password };
        if (password) secrets.push(password);
      }
    }
    const env_ = buildEnvelope(tool.soap, values, security);
    body = env_.body;
    Object.assign(headers, env_.headers);
  } else if (tool.bodyMode === 'json-whole') {
    const v = args.body ?? args[bodyParams[0]?.name ?? 'body'];
    if (v !== undefined) {
      body = typeof v === 'string' && looksLikeJson(v) ? v : JSON.stringify(v);
      headers['content-type'] = 'application/json';
    }
  } else if (tool.bodyMode === 'json-fields') {
    const obj: Record<string, unknown> = {};
    for (const p of bodyParams) if (args[p.name] !== undefined) obj[p.name] = args[p.name];
    body = JSON.stringify(obj);
    headers['content-type'] = 'application/json';
  } else if (tool.bodyMode === 'multipart') {
    parts = [];
    for (const p of bodyParams) {
      const v = args[p.name];
      if (v === undefined || v === null || v === '') continue;
      if (isFileParam(p)) parts.push({ name: p.name, file: fileFrom(v, p.name, opts.files, defaulted.has(p.name)) });
      else if (Array.isArray(v)) for (const item of v) parts.push({ name: p.name, value: scalar(item) });
      else parts.push({ name: p.name, value: scalar(v) });
    }
  } else if (tool.bodyMode === 'graphql' && tool.graphql) {
    const variables: Record<string, unknown> = {};
    for (const p of bodyParams) if (args[p.name] !== undefined) variables[p.name] = args[p.name];
    body = JSON.stringify({ query: tool.graphql.query, ...(tool.graphql.operationName ? { operationName: tool.graphql.operationName } : {}), variables });
    headers['content-type'] = 'application/json';
  } else if (tool.bodyMode === 'form') {
    const form = new URLSearchParams();
    for (const p of bodyParams) if (args[p.name] !== undefined && args[p.name] !== null) form.set(p.name, scalar(args[p.name]));
    body = form.toString();
    headers['content-type'] = 'application/x-www-form-urlencoded';
  }

  // A client certificate (mutual TLS), for HTTPS. Paths may use {{vars}}
  // and ${VARS}; the passphrase is a secret.
  let tls: BuiltRequest['tls'];
  if (env.tls && url.protocol === 'https:') {
    const file = (f?: string) => (f?.trim() ? home(fillTemplate(f.trim(), env, runtime, (n) => vars(n) ?? '')) : undefined);
    const passphrase = env.tls.passphraseVar ? vars(env.tls.passphraseVar) : undefined;
    if (passphrase) secrets.push(passphrase);
    tls = { cert: file(env.tls.certFile), key: file(env.tls.keyFile), pfx: file(env.tls.pfxFile), ca: file(env.tls.caFile), passphrase };
    if (!tls.cert && !tls.key && !tls.pfx && !tls.ca) tls = undefined;
  }

  return { method: tool.method, url: url.toString(), headers, body, parts, tls, graphql: tool.bodyMode === 'graphql' || undefined, secrets: secrets.filter((s) => s.length >= 4) };
}

/// Multipart parts as bytes, with the boundary in their content type.
export async function encodeParts(parts: Part[]): Promise<{ body: Uint8Array; type: string }> {
  const fd = new FormData();
  for (const p of parts) {
    if (!p.file) {
      fd.append(p.name, p.value ?? '');
      continue;
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      const raw = p.file.path ? await fs.promises.readFile(p.file.path) : Buffer.from(p.file.base64 ?? '', 'base64');
      bytes = new Uint8Array(raw.byteLength);
      bytes.set(raw);
    } catch (e) {
      throw new Error(`Could not read ${p.file.path}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}.`);
    }
    fd.append(p.name, new Blob([bytes], { type: p.file.contentType || 'application/octet-stream' }), p.file.filename);
  }
  const r = new Request('http://multipart.invalid/', { method: 'POST', body: fd });
  return { body: new Uint8Array(await r.arrayBuffer()), type: r.headers.get('content-type') ?? 'multipart/form-data' };
}

/// The certificate files read for node's TLS.
function readTls(t: NonNullable<BuiltRequest['tls']>, url: string) {
  const read = (f: string | undefined, what: string) => {
    if (!f) return undefined;
    try {
      return fs.readFileSync(f);
    } catch (e) {
      throw new Error(`Could not read the ${what} at ${f}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}. Check the environment's client certificate.`);
    }
  };
  return {
    cert: read(t.cert, 'client certificate'),
    key: read(t.key, 'client key'),
    pfx: read(t.pfx, 'certificate bundle'),
    ca: read(t.ca, 'CA certificate'),
    passphrase: t.passphrase,
    rejectUnauthorized: !isLocalHttps(url),
  };
}

/// What a multipart body looks like to a person: one line per field.
export const describeParts = (parts: Part[]) => parts.map((p) => (p.file ? `${p.name}=@${p.file.filename}` : `${p.name}=${p.value ?? ''}`)).join('\n');

/// The most of a response the app will show a person.
const FULL_LIMIT = 5_000_000;
const MAX_REDIRECTS = 5;

/// A response body, read no further than BODY_CAP bytes: an endless or
/// huge answer can't fill memory.
async function readCapped(res: Response): Promise<{ raw: string; cut: boolean; bytes: number }> {
  if (!res.body) return { raw: '', cut: false, bytes: 0 };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.byteLength > BODY_CAP) {
      chunks.push(value.subarray(0, BODY_CAP - bytes));
      bytes = BODY_CAP;
      cut = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    bytes += value.byteLength;
  }
  return { raw: Buffer.concat(chunks).toString('utf8'), cut, bytes };
}

export interface CallResult {
  ok: boolean;
  status: number;
  statusText: string;
  durationMs: number;
  contentType: string;
  /// The body as handed to an agent: compact JSON when it was JSON, cut at
  /// the tool's response limit, secrets scrubbed.
  body: string;
  truncated: boolean;
  /// Response headers, lower-cased, secrets scrubbed.
  headers: Record<string, string>;
  /// When the body was cut for agents: the whole of it, for people to read.
  full?: string;
  /// Size of the body as received.
  bytes: number;
  /// The whole body parsed, when it was JSON — for captures, which must see
  /// past the response limit. Never shown or sent to an agent as is.
  json?: unknown;
  /// The request as sent, secrets scrubbed — for the person, not the agent.
  /// `parts`: a multipart body's fields, files by name.
  request: { method: string; url: string; headers: Record<string, string>; body?: string; parts?: { name: string; value?: string; file?: string }[] };
}

export async function send(req: BuiltRequest, opts: { limit?: number; timeoutMs?: number; fetchImpl?: typeof fetch } = {}): Promise<CallResult> {
  const started = Date.now();
  const limit = opts.limit ?? DEFAULT_RESPONSE_LIMIT;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
  let res: Response;
  let redirectNote = '';
  try {
    let body: string | Uint8Array | undefined = req.body;
    const headers = { ...req.headers };
    if (req.parts) {
      const enc = await encodeParts(req.parts);
      body = enc.body;
      headers['content-type'] = enc.type;
    }
    const doFetch = opts.fetchImpl ?? (req.tls ? nodeFetch(readTls(req.tls, req.url)) : localFetch);
    // Redirects followed by hand, and only within the same origin: the
    // sign-in headers, ${SECRET}s and body were meant for this one place —
    // not another host, nor the same one over plain http.
    let url = req.url;
    let method = req.method;
    for (let hop = 0; ; hop++) {
      res = await doFetch(url, { method, headers, body: body as BodyInit | undefined, signal: controller.signal, redirect: 'manual' });
      const loc = res.status >= 300 && res.status < 400 && res.status !== 304 ? res.headers.get('location') : null;
      if (!loc || hop >= MAX_REDIRECTS) break;
      let next: URL;
      try {
        next = new URL(loc, url);
      } catch {
        break;
      }
      if (next.origin !== new URL(url).origin) {
        redirectNote = ` — not followed to ${next.origin}: overapi follows redirects only within ${new URL(url).origin}`;
        break;
      }
      await res.body?.cancel().catch(() => undefined);
      // 303 (and 301/302 after a POST) asks for the new address with a GET.
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        if (method !== 'HEAD') method = 'GET';
        body = undefined;
        delete headers['content-type'];
        delete headers['content-length'];
      }
      url = next.toString();
    }
  } catch (e) {
    clearTimeout(timer);
    const err = e as Error & { cause?: { code?: string } };
    if (/^Could not read /.test(err.message)) throw err;
    const reason = err.name === 'AbortError' ? `no answer after ${Math.round((opts.timeoutMs ?? 30_000) / 1000)} s` : (err.cause?.code ?? err.message);
    throw new Error(scrub(`Could not reach ${new URL(req.url).origin}: ${reason}.`, req.secrets));
  }
  const { raw, cut, bytes } = await readCapped(res).finally(() => clearTimeout(timer));
  const contentType = res.headers.get('content-type') ?? '';
  let text = raw;
  let json: unknown;
  let ok = res.ok;
  let statusText = res.statusText + redirectNote;
  if (cut) {
    // Past the cap: kept as text — half a JSON document isn't one.
  } else if (/json/i.test(contentType) || looksLikeJson(raw)) {
    try {
      json = JSON.parse(raw);
      // Compact: every character is context the agent pays for. The app
      // re-indents it for people.
      text = JSON.stringify(json);
      // GraphQL answers 200 with its errors in the body: nothing back but
      // errors is a failure, whatever the status says.
      const g = json as { data?: unknown; errors?: { message?: string }[] };
      if (req.graphql && Array.isArray(g?.errors) && g.errors.length && (g.data === null || g.data === undefined)) {
        ok = false;
        statusText = `GraphQL error: ${g.errors[0]?.message ?? 'unknown'}`;
      }
    } catch {
      // Not JSON after all; keep it as sent.
    }
  } else if (/xml/i.test(contentType) || raw.trimStart().startsWith('<?xml') || /^\s*<[\w:]*Envelope[\s>]/.test(raw)) {
    // XML — a SOAP envelope above all — handed on as JSON: agents, kept
    // values and tests all read JSON. A Fault is an error, whatever the
    // HTTP status says.
    const soap = readEnvelope(raw);
    if (soap) {
      json = soap.json;
      if (soap.fault) {
        ok = false;
        statusText = `SOAP Fault: ${soap.fault.message}`;
      }
      text = JSON.stringify(json);
    } else {
      const x = readXml(raw);
      if (x !== undefined) {
        json = x;
        text = JSON.stringify(x);
      }
    }
  }
  text = scrub(text, req.secrets);
  if (cut) text += `\n… [stopped reading at ${BODY_CAP} bytes]`;
  const truncated = cut || text.length > limit;
  // People see all of it (up to a sane size); agents get the cut.
  const full = truncated ? text.slice(0, FULL_LIMIT) : undefined;
  if (truncated) text = `${text.slice(0, limit)}\n… [cut at ${limit} of ${text.length} characters — narrow the request with its filters or paging]`;
  return {
    ok,
    status: res.status,
    statusText,
    durationMs: Date.now() - started,
    contentType,
    body: text,
    truncated,
    full,
    headers: Object.fromEntries([...res.headers.entries()].map(([k, v]) => [k.toLowerCase(), scrub(v, req.secrets)])),
    bytes,
    json,
    request: shown(req),
  };
}

export function shown(req: BuiltRequest): CallResult['request'] {
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, scrub(v, req.secrets)]));
  if (req.parts) {
    const parts = req.parts.map((p) => (p.file ? { name: p.name, file: p.file.filename } : { name: p.name, value: scrub(p.value ?? '', req.secrets) }));
    return { method: req.method, url: scrub(req.url, req.secrets), headers, body: scrub(describeParts(req.parts), req.secrets), parts };
  }
  return { method: req.method, url: scrub(req.url, req.secrets), headers, body: req.body === undefined ? undefined : scrub(req.body, req.secrets) };
}

export function scrub(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s) continue;
    // As sent, URL-encoded, inside a JSON string, and base64 — the ways an
    // API commonly echoes a value back.
    for (const form of new Set([s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1), Buffer.from(s).toString('base64')])) if (form) out = out.split(form).join('•••');
  }
  return out;
}

function scalar(v: unknown): string {
  return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
}

function looksLikeJson(s: string): boolean {
  const t = s.trim();
  return (t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'));
}
