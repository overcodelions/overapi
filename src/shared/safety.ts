// A first guess at what a call does, from its method and path. The person
// curating the project has the last word; this only sets the default, and
// errs toward the stricter class when the two signals disagree.

import type { BodyMode, HttpMethod, JsonSchema, Safety } from './project';

/// POSTs that only read. Legacy APIs use POST for search because the
/// query did not fit in a URL, and treating those as writes would hide the
/// most useful tool in the API.
const READ_ACTION = /\/(search|query|find|lookup|filter|list|export|report|preview|validate|calculate|quote|estimate)(\/|$)/i;

/// Paths that destroy whatever their method, from APIs that predate REST:
/// `POST /orders/{id}/delete`, `GET /purge`.
const DESTRUCTIVE_ACTION = /\/(delete|remove|destroy|purge|wipe|truncate|drop|void|revoke|terminate)(\/|$)/i;

/// `body`: how the tool sends its body. A search POST is only a read when
/// its body is a set of named fields; a body the agent writes whole could
/// be anything the endpoint accepts — `mutation {…}` to a /query route.
export function safetyFor(method: HttpMethod | string, path: string, body?: { mode: BodyMode; schema?: JsonSchema }): Safety {
  const m = method.toUpperCase();
  if (DESTRUCTIVE_ACTION.test(path) || m === 'DELETE') return 'destructive';
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'read';
  if (m === 'POST' && READ_ACTION.test(path) && !(body && freeBody(body.mode, body.schema))) return 'read';
  return 'write';
}

/// A body the agent controls whole: `json-whole` with no named fields to
/// hold it to (an object with properties, or a list of such).
export function freeBody(mode: BodyMode, schema?: JsonSchema): boolean {
  if (mode !== 'json-whole') return false;
  const s = (schema?.type === 'array' ? schema.items : schema) as JsonSchema | undefined;
  return !(s?.type === 'object' && s.properties && Object.keys(s.properties).length);
}

/// GraphQL source with comments and strings blanked, so keywords inside
/// them don't count.
const gqlCode = (q: string) => q.replace(/"""[\s\S]*?"""|"(?:[^"\\\n]|\\.)*"|#[^\n]*/g, ' ');

/// The operations a GraphQL document defines, in order: `{ … }` alone is
/// a query.
export function graphqlOperations(query: string): { type: 'query' | 'mutation' | 'subscription'; name?: string }[] {
  const code = gqlCode(query);
  const ops: { type: 'query' | 'mutation' | 'subscription'; name?: string }[] = [];
  let depth = 0;
  let parens = 0;
  // A keyword has opened a definition whose selection set is still to come.
  let declared = false;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '(') parens++;
    else if (c === ')') parens = Math.max(0, parens - 1);
    else if (parens) continue;
    else if (c === '{') {
      if (depth === 0 && !declared) ops.push({ type: 'query' });
      if (depth === 0) declared = false;
      depth++;
    } else if (c === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[a-z]/.test(c) && (i === 0 || !/\w/.test(code[i - 1]))) {
      const m = /^(query|mutation|subscription|fragment)\b\s*([A-Za-z_]\w*)?/.exec(code.slice(i, i + 200));
      if (m) {
        if (m[1] !== 'fragment') ops.push({ type: m[1] as 'query', name: m[2] });
        declared = true;
        i += m[0].length - 1;
      }
    }
  }
  return ops;
}

/// A GraphQL operation's class. A mutation is a write — destructive when
/// a root field says so — and anything unclear is a write.
export function graphqlSafety(query: string, operationName?: string): Safety {
  const ops = graphqlOperations(query);
  const chosen = operationName ? ops.filter((o) => o.name === operationName) : ops;
  // No named match, or several unnamed: the server picks; assume the worst.
  const pool = chosen.length ? chosen : ops;
  if (!pool.length) return 'write';
  if (pool.some((o) => o.type === 'mutation')) {
    return /\b(delete|remove|destroy|purge|drop|revoke|wipe|truncate|terminate)\w*\s*[({]/i.test(gqlCode(query)) ? 'destructive' : 'write';
  }
  return 'read';
}

/// A JSON body that is a GraphQL request: `{ query, variables?, operationName? }`.
export function isGraphqlRequest(v: unknown): v is { query: string; variables?: Record<string, unknown>; operationName?: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.query !== 'string') return false;
  if (o.variables !== undefined && o.variables !== null && typeof o.variables !== 'object') return false;
  const code = gqlCode(o.query).trimStart();
  return /^(\{|(query|mutation|subscription|fragment)\b)/.test(code) || (typeof o.operationName === 'string' && /[{}]/.test(code));
}
