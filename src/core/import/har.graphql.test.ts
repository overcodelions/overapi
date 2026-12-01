import { describe, expect, it } from 'vitest';
import { importHar } from './har';
import { importPostman } from './postman';

const post = (url: string, body: unknown, response: unknown = { data: {} }) => ({
  request: { method: 'POST', url, headers: [{ name: 'Content-Type', value: 'application/json' }], postData: { mimeType: 'application/json', text: JSON.stringify(body) } },
  response: { status: 200, content: { mimeType: 'application/json', text: JSON.stringify(response) } },
});

describe('HAR import of GraphQL traffic', () => {
  const p = importHar({
    log: {
      entries: [
        post('https://app.acme.example/query', { query: 'query Orders($first: Int) { orders(first: $first) { id } }', operationName: 'Orders', variables: { first: 5 } }),
        post('https://app.acme.example/query', { query: 'mutation CancelOrder($id: ID!) { cancelOrder(id: $id) { id } }', operationName: 'CancelOrder', variables: { id: '7' } }),
        post('https://app.acme.example/query', [
          { query: '{ me { name } }' },
          { query: 'mutation { deleteCart(id: 1) { ok } }' },
        ]),
      ],
    },
  });
  const by = (name: string) => p.tools.find((t) => t.name === name)!;

  it('keeps the query fixed and makes only its variables arguments', () => {
    const t = by('orders');
    expect(t.bodyMode).toBe('graphql');
    expect(t.graphql).toEqual({ query: 'query Orders($first: Int) { orders(first: $first) { id } }', operationName: 'Orders' });
    expect(t.params.map((x) => x.name)).toEqual(['first']);
    expect(t.params.some((x) => x.name === 'query')).toBe(false);
    expect(t.safety).toBe('read');
  });

  it('classes a mutation on a /query address as a write, not a read', () => {
    expect(by('cancel_order').safety).toBe('write');
    expect(by('cancel_order').params.map((x) => x.name)).toEqual(['id']);
  });

  it('splits a batch into one tool per operation', () => {
    expect(by('me').safety).toBe('read');
    expect(by('delete_cart').safety).toBe('destructive');
    expect(p.tools).toHaveLength(4);
    expect(new Set(p.tools.map((t) => t.id)).size).toBe(4);
  });

  it('marks a /search POST with a free-form body as a write, a structured one as a read', () => {
    const q = importHar({
      log: {
        entries: [
          post('https://app.acme.example/api/search', ['a', 'b']),
          post('https://app.acme.example/api/orders/search', { q: 'shoes', page: 2 }),
        ],
      },
    });
    expect(q.tools.find((t) => t.path === '/search')!.safety).toBe('write');
    expect(q.tools.find((t) => t.path === '/orders/search')!.safety).toBe('read');
  });
});

describe('Postman import of GraphQL', () => {
  const col = (body: unknown) =>
    importPostman({ info: { name: 'X', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ name: 'Op', request: { method: 'POST', url: 'https://x.example/query', body } }] });

  it('classes graphql mode by operation', () => {
    const t = col({ mode: 'graphql', graphql: { query: 'mutation { pay(id: 1) { ok } }', variables: '' } }).tools[0];
    expect(t.bodyMode).toBe('graphql');
    expect(t.safety).toBe('write');
  });

  it('treats a raw JSON GraphQL request as GraphQL, not a free query string', () => {
    const t = col({ mode: 'raw', raw: JSON.stringify({ query: 'mutation M($id: ID!) { pay(id: $id) { ok } }', variables: { id: 1 } }) }).tools[0];
    expect(t.bodyMode).toBe('graphql');
    expect(t.graphql?.query).toContain('mutation M');
    expect(t.params.map((x) => x.name)).toEqual(['id']);
    expect(t.safety).toBe('write');
  });
});
