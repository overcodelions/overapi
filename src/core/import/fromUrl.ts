// Importing from a URL, including the common case where the URL is not a
// spec but a page that LINKS to specs — Productboard's
// developer.productboard.com/openapi lists one OpenAPI file per area
// (notes, entities, teams…). Each linked spec is fetched, imported, and
// merged into one project, grouped by area.
//
// Electron-free; `fetchImpl` is injectable for tests.

import type { Project, ToolDef } from '../../shared/project';
import { emptyProject, varPrefix, type AuthSpec } from '../../shared/project';
import { uniqueNames, distinctNames } from '../../shared/naming';
import { importText } from './index';
import { importGraphql, INTROSPECTION_QUERY, isGraphqlIntrospection } from './graphql';
import { isPrivateHost } from '../../shared/network';

const SPEC_FILE = /\.(ya?ml|json)(\?|#|$)/i;
const SPEC_HINT = /openapi|swagger|api-docs|spec/i;
/// More than this and it is probably not a spec index but a site.
const MAX_SPECS = 40;
/// The largest answer read from any URL. Big specs are a few MB.
export const MAX_BODY = 20 * 1024 * 1024;

/// A response's text, refused past `max` bytes rather than held in memory.
export async function readCapped(res: Response, max = MAX_BODY): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > max) throw new Error(`${res.url || 'That URL'} answered more than ${Math.round(max / 1048576)} MB.`);
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${res.url || 'That URL'} answered more than ${Math.round(max / 1048576)} MB.`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

const METADATA_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal', '100.100.100.200', '168.63.129.16', 'fd00:ec2::254']);

/// IPv4 as written in an IPv4-mapped IPv6 address: ::ffff:a9fe:a9fe -> 169.254.169.254.
function mappedV4(host: string): string {
  const m = /^::ffff:(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i.exec(host);
  if (!m) return host;
  if (m[3]) return m[3];
  const [a, b] = [parseInt(m[1], 16), parseInt(m[2], 16)];
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
}

/// The site a host belongs to: its last two labels, three under a
/// two-letter country's second level (acme.co.uk). An IP is its own site.
export function siteOf(host: string): string {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (/^[\d.]+$/.test(h) || h.includes(':')) return h;
  const labels = h.split('.');
  const n = labels.length >= 3 && labels[labels.length - 1].length === 2 && /^(co|com|net|org|gov|ac|edu|ne|or|go)$/.test(labels[labels.length - 2]) ? 3 : 2;
  return labels.slice(-n).join('.');
}

/// Whether a spec URL that came from a page or a model — not from the
/// person — may be fetched, given the site it was found on. Same site only;
/// never cloud metadata or link-local; this machine or a private network
/// only when the site itself is there. A docs page (or a model reading
/// one) can't send overapi to 169.254.169.254.
export function allowedSpecUrl(url: string, siteUrl: string): boolean {
  let u: URL;
  let site: URL;
  try {
    u = new URL(url);
    site = new URL(siteUrl);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return false;
  const host = mappedV4(u.hostname.toLowerCase().replace(/^\[|\]$/g, ''));
  if (METADATA_HOSTS.has(host) || /^169\.254\./.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return false;
  if (isPrivateHost(`http://${host.includes(':') ? `[${host}]` : host}/`) && !isPrivateHost(site.origin)) return false;
  return siteOf(host) === siteOf(site.hostname);
}

/// Links on an HTML page that look like spec files, made absolute.
export function specLinks(html: string, pageUrl: string): string[] {
  const out = new Set<string>();
  const pageHints = SPEC_HINT.test(pageUrl) || /openapi|swagger/i.test(html);
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const href = m[1];
    if (!SPEC_FILE.test(href)) continue;
    if (!pageHints && !SPEC_HINT.test(href)) continue;
    try {
      const abs = new URL(href, pageUrl);
      if (allowedSpecUrl(abs.toString(), pageUrl)) out.add(abs.toString());
    } catch {
      // Not a URL.
    }
  }
  return [...out].slice(0, MAX_SPECS);
}

/// A name from the host: developer.productboard.com -> Productboard.
export function titleFromHost(url: string): string {
  try {
    const part = new URL(url).hostname.split('.').find((p) => !/^(www|developer|developers|docs|api|apis|dev|com|io|net|org|co)$/.test(p)) ?? 'API';
    return part.charAt(0).toUpperCase() + part.slice(1);
  } catch {
    return 'API';
  }
}

/// Several imported specs as one project: the first one's environments
/// (others' added when their names differ), every tool, ids unique, names
/// unique, and each spec's tools grouped under its file name when the spec
/// gave them no tags of their own.
export function mergeProjects(parts: { project: Project; ref: string }[], title: string, ref: string): Project {
  const merged = emptyProject(title);
  merged.source = { kind: 'openapi', ref, importedAt: new Date().toISOString() };
  merged.description = `${title}, from ${parts.length} OpenAPI files: ${parts.map((p) => stem(p.ref)).join(', ')}.`;
  const seen = new Set<string>();
  const tools: ToolDef[] = [];
  for (const { project, ref: partRef } of parts) {
    for (const e of project.envs) if (!merged.envs.some((x) => x.name === e.name)) merged.envs.push(e);
    for (const t of project.tools) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      tools.push(t.origin?.tags?.length ? t : { ...t, group: stem(partRef) });
    }
  }
  const names = distinctNames(tools.map((t) => ({ name: t.name, path: t.path })));
  merged.tools = tools.map((t, i) => ({ ...t, name: names[i] }));
  // Each part named its secrets after its own title (ANALYTICS_TOKEN); the
  // merged API names them after itself (PRODUCTBOARD_TOKEN).
  const prefix = varPrefix(merged.name);
  const rename = (a: AuthSpec): AuthSpec =>
    a.type === 'bearer'
      ? { ...a, tokenVar: `${prefix}_TOKEN` }
      : a.type === 'apiKey'
        ? { ...a, valueVar: `${prefix}_API_KEY` }
        : a.type === 'basic'
          ? { ...a, userVar: `${prefix}_USER`, passVar: `${prefix}_PASSWORD` }
          : a;
  merged.envs = merged.envs.map((e) => ({ ...e, auth: rename(e.auth) }));
  return merged;
}

/// Where specs usually live, relative to a docs or API origin.
export const USUAL_SPEC_PATHS = ['/openapi', '/openapi.json', '/openapi.yaml', '/swagger.json', '/swagger.yaml', '/v3/api-docs', '/api-docs', '/swagger/v1/swagger.json', '/api/openapi.json', '/docs/openapi.json'];

/// Tries the usual places on the URL's site. The first that imports wins;
/// none is not an error, just null.
export async function probeSpecs(url: string, fetchImpl: typeof fetch = fetch): Promise<UrlImport | null> {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  const tries = await Promise.all(
    USUAL_SPEC_PATHS.map((p) =>
      importFromUrl(origin + p, withTimeout(fetchImpl, 8000), { graphql: false }).then(
        (r) => r,
        () => null,
      ),
    ),
  );
  return tries.find((r): r is UrlImport => !!r) ?? null;
}

/// Spec URLs found by someone (a model browsing the docs) imported and,
/// when several, merged.
export async function importSpecUrls(urls: string[], siteUrl: string, fetchImpl: typeof fetch = fetch): Promise<UrlImport> {
  // A model reading docs can be steered by what it reads: only spec files on
  // the docs site itself are fetched.
  const allowed = urls.filter((u) => allowedSpecUrl(u, siteUrl));
  if (!allowed.length) throw new Error(`None of the ${urls.length} spec link${urls.length === 1 ? '' : 's'} found ${urls.length === 1 ? 'is' : 'are'} on ${hostOf(siteUrl)}, so none was fetched.`);
  // A redirect is held to the same rule as the link it came from.
  const onSite: typeof fetch = async (input, init) => {
    let url = String(input);
    for (let hop = 0; ; hop++) {
      const res = await fetchImpl(url, { ...init, redirect: 'manual' });
      const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!loc) return res;
      const next = new URL(loc, url).toString();
      if (hop >= 5 || !allowedSpecUrl(next, siteUrl)) throw new Error(`${url} redirects to ${next}, which isn’t on ${hostOf(siteUrl)}.`);
      url = next;
    }
  };
  const results = await Promise.all(
    allowed.slice(0, MAX_SPECS).map((u) =>
      importFromUrl(u, onSite).then(
        (r) => ({ ok: true as const, project: r.project, ref: u }),
        (e: Error) => ({ ok: false as const, ref: u, error: e.message }),
      ),
    ),
  );
  const good = results.filter((r): r is { ok: true; project: Project; ref: string } => r.ok);
  if (!good.length) throw new Error(`None of the ${urls.length} spec link${urls.length === 1 ? '' : 's'} found imported.`);
  const project = good.length === 1 ? good[0].project : mergeProjects(good, titleFromHost(siteUrl), siteUrl);
  const bad = results.filter((r) => !r.ok).map((r) => stem(r.ref));
  return { project, note: `Found ${good.length} spec${good.length === 1 ? '' : 's'} on the docs site (${project.tools.length} requests)${bad.length ? `; skipped ${bad.join(', ')}` : ''}.` };
}

function withTimeout(f: typeof fetch, ms: number): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), ms);
    return f(input, { ...init, signal: c.signal }).finally(() => clearTimeout(t));
  }) as typeof fetch;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function stem(ref: string): string {
  return (ref.split('/').pop() ?? ref).replace(/\.(ya?ml|json)(\?.*)?$/i, '');
}

export interface UrlImport {
  project: Project;
  /// A line for the person: what was found and what was skipped.
  note?: string;
}

/// Fetch a URL and import it: a spec, a capture or collection, or a page
/// linking to specs. Throws with a plain reason when it is none of these —
/// the caller can then hand the page to discovery instead.
/// `graphql`: also ask the URL for a GraphQL schema when it isn't a spec.
/// Off when guessing at many URLs (probeSpecs).
export async function importFromUrl(url: string, fetchImpl: typeof fetch = fetch, opts: { graphql?: boolean } = {}): Promise<UrlImport> {
  const get = async (u: string) => {
    const res = await fetchImpl(u, { headers: { accept: 'application/json, application/yaml, text/yaml, text/html;q=0.8, */*;q=0.5' } });
    if (!res.ok) throw new Error(`${u} answered ${res.status} ${res.statusText}.`);
    return readCapped(res);
  };
  // A GraphQL endpoint answers its own schema when asked.
  const graphql = async (): Promise<UrlImport | null> => {
    if (opts.graphql === false) return null;
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ query: INTROSPECTION_QUERY }) });
      if (!res.ok) return null;
      const doc = JSON.parse(await readCapped(res));
      return isGraphqlIntrospection(doc) ? { project: importGraphql(doc, url, url) } : null;
    } catch {
      return null;
    }
  };
  if (/graphql/i.test(url)) {
    const g = await graphql();
    if (g) return g;
  }
  let text: string;
  try {
    text = await get(url);
  } catch (e) {
    // GraphQL endpoints often refuse a plain GET.
    const g = await graphql();
    if (g) return g;
    throw e;
  }
  try {
    return { project: importText(text, url) };
  } catch (direct) {
    if (!/^\s*</.test(text)) {
      const g = await graphql();
      if (g) return g;
      throw direct;
    }
  }
  const links = specLinks(text, url);
  if (!links.length) throw new Error('That page is not a spec and links to none. Try From documentation, which reads the page itself.');

  const results = await Promise.all(
    links.map(async (u) => {
      try {
        return { ok: true as const, project: importText(await get(u), u), ref: u };
      } catch (e) {
        return { ok: false as const, ref: u, error: (e as Error).message };
      }
    }),
  );
  const good = results.filter((r): r is { ok: true; project: Project; ref: string } => r.ok);
  if (!good.length) throw new Error(`The page links to ${links.length} spec file${links.length === 1 ? '' : 's'}, but none of them imported.`);
  const bad = results.filter((r) => !r.ok).map((r) => stem(r.ref));
  const project = good.length === 1 ? good[0].project : mergeProjects(good, titleFromHost(url), url);
  return {
    project,
    note: `Imported ${good.length} spec${good.length === 1 ? '' : 's'} linked from that page (${project.tools.length} requests)${bad.length ? `; skipped ${bad.join(', ')}` : ''}.`,
  };
}
