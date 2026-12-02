import { describe, expect, it } from 'vitest';
import { freeBody, graphqlOperations, graphqlSafety, isGraphqlRequest, safetyFor } from './safety';

describe('safetyFor', () => {
  it('keeps a search POST with named fields a read', () => {
    expect(safetyFor('POST', '/orders/search')).toBe('read');
    expect(safetyFor('POST', '/orders/search', { mode: 'json-fields' })).toBe('read');
    expect(safetyFor('POST', '/orders/search', { mode: 'json-whole', schema: { type: 'object', properties: { q: { type: 'string' } } } })).toBe('read');
  });

  it('does not call a search POST a read when the agent writes its body whole', () => {
    expect(safetyFor('POST', '/query', { mode: 'json-whole', schema: {} })).toBe('write');
    expect(safetyFor('POST', '/api/search', { mode: 'json-whole', schema: { type: 'string' } })).toBe('write');
    expect(safetyFor('POST', '/orders', { mode: 'json-whole', schema: {} })).toBe('write');
    expect(safetyFor('GET', '/query', { mode: 'json-whole' })).toBe('read');
  });

  it('freeBody', () => {
    expect(freeBody('json-fields')).toBe(false);
    expect(freeBody('json-whole', {})).toBe(true);
    expect(freeBody('json-whole', { type: 'array', items: { type: 'object', properties: { a: {} } } })).toBe(false);
  });
});

describe('GraphQL safety', () => {
  it('classes by operation type, not address', () => {
    expect(graphqlSafety('{ orders { id } }')).toBe('read');
    expect(graphqlSafety('query Q { orders { id } }')).toBe('read');
    expect(graphqlSafety('mutation { createOrder(x: 1) { id } }')).toBe('write');
    expect(graphqlSafety('mutation M { deleteOrder(id: 1) { id } }')).toBe('destructive');
    expect(graphqlSafety('# a query\nmutation { pay { id } }')).toBe('write');
    expect(graphqlSafety('')).toBe('write');
  });

  it('ignores keywords in strings and comments, and picks the named operation', () => {
    expect(graphqlSafety('query { search(q: "mutation { x }") { id } } # mutation')).toBe('read');
    const doc = 'query A { a } mutation B { b }';
    expect(graphqlSafety(doc, 'A')).toBe('read');
    expect(graphqlSafety(doc, 'B')).toBe('write');
    expect(graphqlSafety(doc)).toBe('write');
    expect(graphqlOperations('fragment F on T { id } query Q($x: In = {a: 1}) { ...F }')).toEqual([{ type: 'query', name: 'Q' }]);
  });

  it('recognises GraphQL request bodies', () => {
    expect(isGraphqlRequest({ query: '{ me { id } }' })).toBe(true);
    expect(isGraphqlRequest({ query: 'mutation { x }', variables: { a: 1 } })).toBe(true);
    expect(isGraphqlRequest({ query: 'shoes', page: 2 })).toBe(false);
    expect(isGraphqlRequest({ query: 'name:"x"' })).toBe(false);
    expect(isGraphqlRequest([{ query: '{ a }' }])).toBe(false);
  });
});
