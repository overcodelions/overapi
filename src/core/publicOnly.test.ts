import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRequest, send } from './http';
import { localFetch, nodeFetch } from './localFetch';
import https from 'node:https';
import { checkedLookup, installPublicOnly, isPublicAddress, PUBLIC_ONLY_SETTING, publicFetch } from './publicOnly';
import type { EnvDef, ToolDef } from '../shared/project';

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.2.1',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::127.0.0.1',
    'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%lo0', 'ff02::1', '64:ff9b::a9fe:a9fe', '64:ff9b:1::1',
    '2002:a9fe:a9fe::1', '2001::1', '2001:db8::1', 'not an address',
  ])('refuses %s', (a) => expect(isPublicAddress(a)).toBe(false));

  it.each(['8.8.8.8', '1.1.1.1', '100.128.0.1', '::ffff:8.8.8.8', '2606:4700:4700::1111', '2a00:1450:4001::1'])('lets %s through', (a) =>
    expect(isPublicAddress(a)).toBe(true),
  );
});

describe('OVERAPI_PUBLIC_ONLY', () => {
  const before = process.env[PUBLIC_ONLY_SETTING];
  afterEach(() => {
    if (before === undefined) delete process.env[PUBLIC_ONLY_SETTING];
    else process.env[PUBLIC_ONLY_SETTING] = before;
  });

  const listen = async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/hop') {
        res.writeHead(302, { location: '/ok' });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { server, port: (server.address() as AddressInfo).port };
  };

  const tool: ToolDef = { id: 'GET /ok', name: 'ok', description: '', enabled: true, safety: 'read', method: 'GET', path: '/ok', params: [], bodyMode: 'none' };
  const env = (base: string): EnvDef => ({ name: 'production', baseUrl: base, auth: { type: 'none' }, allowWrites: false });

  it('refuses a name that looks up to a private address', async () => {
    const err = await new Promise<Error | null>((r) => checkedLookup('localhost', {}, (e: Error | null) => r(e)));
    expect(err?.message).toMatch(/isn't a public address/);
  });

  it('refuses loopback by name and by number, and a redirect is no way round', async () => {
    const { server, port } = await listen();
    try {
      process.env[PUBLIC_ONLY_SETTING] = '1';
      await expect(localFetch(`http://127.0.0.1:${port}/ok`)).rejects.toThrow(/public/);
      await expect(localFetch(`http://localhost:${port}/ok`)).rejects.toThrow(/public/);
      await expect(localFetch(`http://[::ffff:127.0.0.1]:${port}/ok`)).rejects.toThrow(/public/);
      await expect(publicFetch(`http://localhost:${port}/hop`)).rejects.toThrow(/public/);
      await expect(nodeFetch({})(`https://localhost:${port}/ok`)).rejects.toThrow(/public/);
      await expect(send(buildRequest(tool, env(`http://localhost:${port}`), {}, () => undefined))).rejects.toThrow(/Could not reach .*public/);

      delete process.env[PUBLIC_ONLY_SETTING];
      const res = await localFetch(`http://127.0.0.1:${port}/ok`);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      server.close();
    }
  });

  it('takes over every fetch and shared agent in the process, only when set', async () => {
    const was = { fetch: globalThis.fetch, http: http.globalAgent, https: https.globalAgent };
    try {
      delete process.env[PUBLIC_ONLY_SETTING];
      installPublicOnly();
      expect(globalThis.fetch).toBe(was.fetch);
      process.env[PUBLIC_ONLY_SETTING] = '1';
      installPublicOnly();
      expect(globalThis.fetch).toBe(publicFetch);
      const { server, port } = await listen();
      try {
        const err = await new Promise<Error>((r) => http.get(`http://localhost:${port}/ok`, () => r(new Error('connected'))).on('error', r));
        expect(err.message).toMatch(/public/);
      } finally {
        server.close();
      }
    } finally {
      globalThis.fetch = was.fetch;
      http.globalAgent = was.http;
      https.globalAgent = was.https;
    }
  });
});
