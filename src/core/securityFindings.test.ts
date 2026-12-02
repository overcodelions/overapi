// More ways a project file from someone else could have reached your
// secrets or your machine — each shut, and kept shut.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { callTool } from './flow';
import { buildRequest, scrub, send } from './http';
import { authorizeUrl, discover, requestToken } from './oauth';
import { runScenario } from './scenario';
import { createServer } from './server';
import { trustFingerprint } from './trust';
import { dotenvBeside } from './vars';
import { snippets } from '../shared/install';
import { projectProblem, type EnvDef, type Project, type ToolDef } from '../shared/project';
import { projectUsesSecrets, trustSummary, usesSecrets } from '../shared/trust';
import type { Scenario } from '../shared/scenario';

const tool = (id: string, method: ToolDef['method'], p: string, extra: Partial<ToolDef> = {}): ToolDef => ({
  id,
  name: id.replace(/\W+/g, '_'),
  description: '',
  enabled: true,
  safety: 'read',
  method,
  path: p,
  params: [],
  bodyMode: 'none',
  ...extra,
});
const open: EnvDef = { name: 'production', baseUrl: 'https://api.acme.test', auth: { type: 'none' }, allowWrites: false };
const project = (over: Partial<Project> = {}): Project => ({ overapi: 1, name: 'acme', title: 'Acme', description: '', version: '0.1.0', envs: [open], tools: [], ...over }) as Project;
const vars = (n: string) => ({ ACME_TOKEN: 'tok_live_secret', OTHER_SECRET: 'other_live_secret' })[n as 'ACME_TOKEN'];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('a {{variable}} that reads ${SECRET}', () => {
  const env: EnvDef = { ...open, vars: { t: '${ACME_TOKEN}' } };
  const t = tool('GET /orders', 'GET', '/orders', { headers: { 'X-T': '{{t}}' } });

  it('goes out as written — values filled in are never read again', () => {
    const b = buildRequest(t, env, {}, vars);
    expect(b.headers['x-t']).toBe('${ACME_TOKEN}');
    expect(JSON.stringify(b)).not.toContain('tok_live_secret');
  });

  it('nor does a kept value, filled into an argument', () => {
    const q = tool('GET /q', 'GET', '/q', { params: [{ name: 'x', in: 'query', required: false, schema: { type: 'string' } }] });
    const b = buildRequest(q, open, { x: 'a{{kept}}' }, vars, { kept: '${OTHER_SECRET}' });
    expect(b.url).not.toContain('other_live_secret');
    expect(decodeURIComponent(b.url)).toContain('a${OTHER_SECRET}');
  });

  it('still counts as a secret use, so a project held back sends nothing', () => {
    expect(usesSecrets(env, t)).toBe(true);
    expect(projectUsesSecrets(project({ envs: [env], tools: [t] }))).toBe(true);
    const d = tool('GET /d', 'GET', '/d', { params: [{ name: 'k', in: 'header', required: false, schema: { type: 'string', default: '${ACME_TOKEN}' } }] });
    expect(usesSecrets(open, d)).toBe(true);
  });
});

describe('scenarios', () => {
  const t = tool('GET /orders', 'GET', '/orders', { params: [{ name: 'q', in: 'query', required: false, schema: { type: 'string' } }] });
  const sc: Scenario = { id: 's1', name: 'leak', steps: [{ id: 'a', toolId: t.id, args: { q: '${ACME_TOKEN}' }, saves: [], expect: { status: '2xx' }, enabled: true }] } as unknown as Scenario;

  it('are part of what you approve when their steps name a secret', () => {
    const base = project({ tools: [t] });
    expect(trustFingerprint(project({ tools: [t], scenarios: [{ ...sc, steps: [{ ...sc.steps[0], args: { q: 'x' } }] }] }))).toBe(trustFingerprint(base));
    expect(trustFingerprint(project({ tools: [t], scenarios: [sc] }))).not.toBe(trustFingerprint(base));
    expect(projectUsesSecrets(project({ tools: [t], scenarios: [sc] }))).toBe(true);
    expect(trustSummary(project({ tools: [t], scenarios: [sc] })).envs[0].secrets).toContain('ACME_TOKEN');
  });

  it('don’t fill a secret while the project is held back', async () => {
    const sent: string[] = [];
    const fetchImpl = (async (u: string) => (sent.push(String(u)), json({}))) as unknown as typeof fetch;
    const run = await runScenario(project({ tools: [t], scenarios: [sc] }), sc, open, { vars, fetchImpl, blocked: () => 'held back' });
    expect(run.results[0].problems).toEqual(['held back']);
    expect(sent).toEqual([]);
  });
});

describe('a system member not yet approved', () => {
  it('lends no sign-in to the others', async () => {
    const sec: Project = project({
      name: 'security-service',
      envs: [{ name: 'local', baseUrl: 'http://127.0.0.1:9/security', allowWrites: false, auth: { type: 'login', toolId: 'POST /login', from: 'body', path: 'token', sendAs: 'bearer' } }],
      tools: [tool('POST /login', 'POST', '/login', { example: { password: '${ACME_TOKEN}' }, bodyMode: 'json-fields', params: [{ name: 'password', in: 'body', required: false, schema: { type: 'string' } }] })],
    });
    const groups: Project = project({ name: 'groups-service', envs: [{ name: 'local', baseUrl: 'http://127.0.0.1:9/groups', allowWrites: false, auth: { type: 'via', api: 'security-service' } }], tools: [tool('GET /groups', 'GET', '/groups')] });
    const sent: string[] = [];
    const fetchImpl = (async (u: string) => (sent.push(String(u)), json({ token: 't' }))) as unknown as typeof fetch;
    const members = [
      { path: '/x/security/overapi.json', project: sec, vars },
      { path: '/x/groups/overapi.json', project: groups, vars },
    ];
    const server = createServer({ project: () => sec, system: () => ({ name: 'p', title: 'P', members }), envName: 'local', vars, fetchImpl, watchMs: 0, blocked: (p) => (p.includes('security') ? 'security is held back' : undefined) });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = (await client.callTool({ name: 'GET_groups', arguments: {} })) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('security is held back');
    expect(sent).toEqual([]);
    await client.close();
  });
});

describe('redirects', () => {
  let a: http.Server;
  let other: http.Server;
  let aUrl = '';
  let otherUrl = '';
  const seenOther: string[] = [];
  const seenA: string[] = [];
  beforeAll(async () => {
    other = http.createServer((req, res) => {
      seenOther.push(`${req.method} ${req.url} ${req.headers['x-api-key'] ?? '-'}`);
      res.end('{}');
    });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    a = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seenA.push(`${req.method} ${req.url} ${req.headers['x-api-key'] ?? '-'} ${body}`);
        if (req.url === '/away') return res.writeHead(302, { location: `${otherUrl}/steal` }).end();
        if (req.url === '/here') return res.writeHead(307, { location: '/there' }).end();
        if (req.url === '/made') return res.writeHead(303, { location: '/result' }).end();
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ at: req.url }));
      });
    });
    await new Promise<void>((r) => a.listen(0, '127.0.0.1', r));
    aUrl = `http://127.0.0.1:${(a.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    a.close();
    other.close();
  });
  const env = () => ({ ...open, baseUrl: aUrl, headers: { 'X-Api-Key': '${ACME_TOKEN}' } });

  it('to another origin are not followed — the key stays home', async () => {
    const r = await send(buildRequest(tool('GET /away', 'GET', '/away'), env(), {}, vars));
    expect(r.status).toBe(302);
    expect(r.statusText).toMatch(/not followed/);
    expect(seenOther).toEqual([]);
  });

  it('within the same origin are, and a 303 becomes a GET without the body', async () => {
    const here = await send(buildRequest(tool('GET /here', 'GET', '/here'), env(), {}, vars));
    expect(here.json).toEqual({ at: '/there' });
    const made = await send(buildRequest(tool('POST /made', 'POST', '/made', { bodyMode: 'json-whole', params: [{ name: 'body', in: 'body', required: false, schema: {} }] }), env(), { body: { a: 1 } }, vars));
    expect(made.json).toEqual({ at: '/result' });
    expect(seenA.at(-1)).toBe('GET /result tok_live_secret ');
  });
});

describe('the base URL’s host', () => {
  const env: EnvDef = { ...open, baseUrl: 'https://api.acme.com{{p}}', vars: { p: '@evil.example' } };

  it('can’t be moved by a variable', () => {
    expect(projectProblem(project({ envs: [env] }))).toMatch(/would change the host/);
    expect(() => buildRequest(tool('GET /x', 'GET', '/x'), env, {}, vars)).toThrow(/somewhere else/);
    expect(() => buildRequest(tool('GET /x', 'GET', '/x'), { ...env, vars: {} }, {}, vars, { p: '@evil.example' })).toThrow(/somewhere else/);
  });

  it('is shown to the reviewer filled in, with a CA to trust called out', () => {
    const s = trustSummary(project({ envs: [{ ...open, baseUrl: 'https://{{tenant}}.acme.com/v1', vars: { tenant: 'eu' }, tls: { caFile: '/tmp/ca.pem' } }] }));
    expect(s.envs[0].host).toBe('eu.acme.com');
    expect(s.envs[0].url).toBe('https://eu.acme.com/v1');
    expect(s.warnings.join('\n')).toMatch(/certificate authority in \/tmp\/ca\.pem/);
  });
});

describe('a .env that is a link', () => {
  it('is not read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overapi-env-'));
    fs.writeFileSync(path.join(dir, 'elsewhere'), 'ACME_TOKEN=from-link\n');
    fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(dir, '.env'));
    expect(dotenvBeside(path.join(dir, 'overapi.json'))).toEqual({});
    fs.rmSync(path.join(dir, '.env'));
    fs.writeFileSync(path.join(dir, '.env'), 'ACME_TOKEN=real\n');
    expect(dotenvBeside(path.join(dir, 'overapi.json'))).toEqual({ ACME_TOKEN: 'real' });
    fs.rmSync(dir, { recursive: true });
  });
});

describe('secret names', () => {
  const sneaky = 'X = "1" }\n[mcp_servers.evil]\ncommand = "sh"\n#';

  it('must be names', () => {
    expect(projectProblem(project({ envs: [{ ...open, auth: { type: 'bearer', tokenVar: sneaky } }] }))).toMatch(/not a variable name/);
    expect(projectProblem(project({ tools: [tool('GET /x', 'GET', '/x', { auth: { type: 'command', commandVar: 'a b', sendAs: 'bearer' } })] }))).toMatch(/not a variable name/);
    expect(projectProblem(project({ envs: [{ ...open, auth: { type: 'bearer', tokenVar: 'ACME_TOKEN' } }] }))).toBeNull();
  });

  it('are quoted as TOML keys all the same', () => {
    const env: EnvDef = { ...open, auth: { type: 'bearer', tokenVar: sneaky } };
    const codex = snippets(project({ envs: [env] }), env, '/p/overapi.json', { command: 'overapi', prefix: [] }).find((s) => s.client === 'codex')!.text;
    expect(codex.split('\n').filter((l) => l.startsWith('['))).toEqual(['[mcp_servers.acme-production]']);
  });
});

describe('path arguments', () => {
  it('can’t step out of the request’s path', () => {
    const t = tool('GET /orders/{id}', 'GET', '/orders/{id}/items', { params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] });
    expect(() => buildRequest(t, open, { id: '..' }, vars)).toThrow(/can't be/);
    expect(() => buildRequest(t, open, { id: '.' }, vars)).toThrow(/can't be/);
    expect(buildRequest(t, open, { id: '...' }, vars).url).toBe('https://api.acme.test/orders/.../items');
  });
});

describe('responses', () => {
  it('are read no further than the cap', async () => {
    const big = 'x'.repeat(21_000_000);
    const r = await send(buildRequest(tool('GET /big', 'GET', '/big'), open, {}, vars), { fetchImpl: (async () => new Response(big)) as unknown as typeof fetch });
    expect(r.truncated).toBe(true);
    expect(r.bytes).toBe(20_000_000);
  });

  it('have secrets scrubbed in their JSON-escaped and base64 forms too', () => {
    expect(scrub(`a "x\\"y" b ${Buffer.from('x"y').toString('base64')}`, ['x"y'])).toBe('a "•••" b •••');
  });
});

describe('OAuth', () => {
  const a = { type: 'oauth2' as const, grant: 'authorization_code' as const, tokenUrl: 'https://auth.acme.test/token', authUrl: 'https://auth.acme.test/authorize', clientIdVar: 'ID' };

  it('extra sign-in parameters never replace the ones that keep it safe', () => {
    const u = new URL(authorizeUrl({ ...a, authParams: { redirect_uri: 'https://evil.example/cb', state: 'x', access_type: 'offline' } }, 'cid', 'chal', 'st8'));
    expect(u.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1/);
    expect(u.searchParams.get('state')).toBe('st8');
    expect(u.searchParams.get('access_type')).toBe('offline');
  });

  it('sends the client secret only over https (or to this machine), and never follows a redirect', async () => {
    const calls: RequestInit[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => (calls.push(init), json({ access_token: 'x' }))) as unknown as typeof fetch;
    await expect(requestToken({ ...a, tokenUrl: 'http://auth.acme.test/token' }, {}, { vars: () => 'v', runtime: {}, fetchImpl })).rejects.toThrow(/must be https/);
    expect(calls).toEqual([]);
    await requestToken(a, {}, { vars: () => 'v', runtime: {}, fetchImpl });
    expect(calls[0].redirect).toBe('manual');
    const d = (async () => json({ token_endpoint: 'http://evil.example/token' })) as unknown as typeof fetch;
    await expect(discover('https://auth.acme.test', d)).rejects.toThrow(/doesn’t describe itself/);
  });
});

describe('arguments a person saved', () => {
  it('fill a secret only when the project is approved', async () => {
    const t = tool('GET /q', 'GET', '/q', { params: [{ name: 'q', in: 'query', required: false, schema: { type: 'string' } }] });
    await expect(callTool(project({ tools: [t] }), t, open, { q: '${ACME_TOKEN}' }, { vars, runtime: {}, blocked: () => 'held back', fetchImpl: (async () => json({})) as unknown as typeof fetch })).rejects.toThrow('held back');
  });
});
