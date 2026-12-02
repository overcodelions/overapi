import { describe, expect, it } from 'vitest';
import { isWsdl } from './wsdl';
import { deref, importOpenApi } from './openapi';
import { parseDocument } from './index';
import { allowedSpecUrl, importSpecUrls, readCapped, specLinks } from './fromUrl';
import { specUrlsFromReply } from '../discover';

describe('isWsdl', () => {
  it('still finds <definitions> after a declaration and comments', () => {
    expect(isWsdl('<?xml version="1.0"?>\n<!-- a -->\n<!-- b --><wsdl:definitions xmlns:wsdl="x">')).toBe(true);
    expect(isWsdl('<!-- a --><schema/>')).toBe(false);
    expect(isWsdl('<!-- never closed <definitions>')).toBe(false);
  });

  it('is linear on a run of comments that ends in something else', () => {
    const t = performance.now();
    expect(isWsdl('<!---->'.repeat(200) + 'x')).toBe(false);
    expect(isWsdl('<!---->'.repeat(200_000) + '<definitions>')).toBe(true);
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe('OpenAPI $ref expansion', () => {
  /// S0 -> two refs to S1 -> two to S2 … : 2^n copies if expanded naively.
  const bomb = (n: number) => {
    const schemas: Record<string, unknown> = { [`S${n}`]: { type: 'string' } };
    for (let i = 0; i < n; i++) schemas[`S${i}`] = { type: 'object', properties: { a: { $ref: `#/components/schemas/S${i + 1}` }, b: { $ref: `#/components/schemas/S${i + 1}` } }, allOf: [{ $ref: `#/components/schemas/S${i + 1}` }, { $ref: `#/components/schemas/S${i + 1}` }] };
    return {
      openapi: '3.0.0',
      info: { title: 'Bomb', version: '1' },
      paths: { '/x': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/S0' } } } }, responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/S0' } } } } } } } },
      components: { schemas },
    };
  };

  it('resolves a doubling chain of refs once each, fast', () => {
    const t = performance.now();
    const p = importOpenApi(bomb(40));
    expect(p.tools).toHaveLength(1);
    expect(performance.now() - t).toBeLessThan(1000);
  });

  it('still cuts a self-referencing schema', () => {
    const d = deref({ a: { $ref: '#/b' }, b: { type: 'object', properties: { next: { $ref: '#/b' } } } }) as any;
    expect(d.a.properties.next.description).toMatch(/Recursive/);
    expect(d.b.properties.next.description).toMatch(/Recursive/);
  });

  it('keeps "__proto__" as a key, never a prototype', () => {
    const doc = JSON.parse('{"openapi":"3.0.0","info":{"title":"P","version":"1"},"paths":{"/x":{"post":{"requestBody":{"content":{"application/json":{"schema":{"allOf":[{"type":"object","properties":{"__proto__":{"type":"string"},"a":{"type":"string"}}}]}}}},"responses":{}}}}}');
    const p = importOpenApi(doc);
    expect(Object.getPrototypeOf(p.tools[0].params)).toBe(Array.prototype);
    expect(({} as any).type).toBeUndefined();
    expect(p.tools[0].params.map((x) => x.name)).toContain('a');
  });
});

describe('YAML aliases', () => {
  it('refuses a billion-laughs document', () => {
    const lines = ['a0: &a0 [x, x, x, x, x, x, x, x, x, x]'];
    for (let i = 1; i <= 9; i++) lines.push(`a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(', ')}]`);
    expect(() => parseDocument(lines.join('\n'))).toThrow(/aliases/);
  });

  it('still reads ordinary aliases', () => {
    expect(parseDocument('a: &x { b: 1 }\nc: *x')).toEqual({ a: { b: 1 }, c: { b: 1 } });
  });
});

describe('spec URLs from pages and models', () => {
  const docs = 'https://developer.acme.example/docs';

  it('keeps the docs site and its parent domain', () => {
    expect(allowedSpecUrl('https://developer.acme.example/openapi.json', docs)).toBe(true);
    expect(allowedSpecUrl('https://api.acme.example/v1/openapi.yaml', docs)).toBe(true);
    expect(allowedSpecUrl('https://files.acme.co.uk/a.json', 'https://docs.acme.co.uk/')).toBe(true);
    expect(allowedSpecUrl('https://acme-lookalike.co.uk/a.json', 'https://docs.acme.co.uk/')).toBe(false);
    expect(allowedSpecUrl('https://evil.example/openapi.json', docs)).toBe(false);
  });

  it('refuses metadata, link-local and private hosts for a public site', () => {
    for (const u of ['http://169.254.169.254/latest/meta-data/', 'http://[::ffff:169.254.169.254]/', 'http://2852039166/', 'http://metadata.google.internal/x.json', 'http://127.0.0.1:8080/openapi.json', 'http://localhost/openapi.json', 'http://10.0.0.5/a.json', 'file:///etc/passwd'])
      expect(allowedSpecUrl(u, docs), u).toBe(false);
  });

  it('allows this machine only when the docs are on it, and never metadata', () => {
    expect(allowedSpecUrl('http://127.0.0.1:8080/openapi.json', 'http://127.0.0.1:8080/docs')).toBe(true);
    expect(allowedSpecUrl('http://169.254.169.254/x.json', 'http://169.254.169.254/')).toBe(false);
  });

  it('filters a model reply and a page’s links', () => {
    const reply = '```spec-urls\nhttps://developer.acme.example/a.json\nhttp://169.254.169.254/latest/meta-data/iam.json\nhttps://evil.example/b.json\n```';
    expect(specUrlsFromReply(reply, docs)).toEqual(['https://developer.acme.example/a.json']);
    expect(specLinks('<a href="/openapi.json">a</a><a href="http://127.0.0.1/openapi.json">b</a>', docs)).toEqual(['https://developer.acme.example/openapi.json']);
  });

  it('importSpecUrls never fetches an off-site URL', async () => {
    const seen: string[] = [];
    const f = (async (u: string) => {
      seen.push(String(u));
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    await expect(importSpecUrls(['http://169.254.169.254/latest/meta-data/x.json'], docs, f)).rejects.toThrow(/none was fetched/);
    expect(seen).toEqual([]);
  });
});

describe('readCapped', () => {
  it('refuses a body past the cap', async () => {
    await expect(readCapped(new Response('x'.repeat(100)), 50)).rejects.toThrow(/more than/);
    expect(await readCapped(new Response('hello'), 50)).toBe('hello');
  });
});
