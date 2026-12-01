// What main checks before doing what the window asks. The window is
// trusted to show things, not to decide them: a path it names must be one
// overapi already knows, a project it saves is rebuilt from known fields,
// and anything that runs a command or approves a project is confirmed in a
// native dialog main draws itself. Pure, so it can be tested without
// Electron.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthSpec, Project } from '../shared/project';
import type { TrustSummary } from '../shared/trust';

/// The fields a project file has (shared/project.ts) — nothing else is
/// written, whatever the window sends.
export const PROJECT_KEYS = ['overapi', 'name', 'title', 'description', 'version', 'instructions', 'source', 'envs', 'tools', 'scenarios', 'review', 'examples'] as const satisfies readonly (keyof Project)[];

export function pickProjectFields(p: Project): Project {
  const out: Record<string, unknown> = {};
  for (const k of PROJECT_KEYS) if (p[k] !== undefined) out[k] = p[k];
  return out as unknown as Project;
}

/// A project file overapi knows: one it made or the person opened.
export function isKnownProject(p: unknown, known: readonly string[]): p is string {
  return typeof p === 'string' && path.isAbsolute(p) && p.toLowerCase().endsWith('.json') && known.includes(p);
}

/// A workspace file overapi knows, by its one file name.
export function isKnownSystem(p: unknown, known: readonly string[], fileName: string): p is string {
  return typeof p === 'string' && path.isAbsolute(p) && path.basename(p) === fileName && known.includes(p);
}

/// What deleting a project may move to the Trash: its folder when overapi
/// made it (under the projects folder), else only the file itself.
export function trashTarget(file: string, projectsDir: string): string {
  const dir = path.dirname(path.resolve(file));
  const rel = path.relative(path.resolve(projectsDir), dir);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? dir : path.resolve(file);
}

/// A name for `claude mcp add`/`remove`: never something it reads as a flag.
export function cleanServerName(name: string): string {
  return name.replace(/[^a-z0-9-]/gi, '-').replace(/^-+/, '').toLowerCase() || 'api';
}

/// Whether a frame's URL is the app's own page: the dev server's origin in
/// development, else exactly the bundled index.html.
export function isOwnPage(url: string | undefined, expected: { dev?: string; file: string }): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (expected.dev) {
    try {
      return u.origin === new URL(expected.dev).origin;
    } catch {
      return false;
    }
  }
  if (u.protocol !== 'file:' || u.host) return false;
  try {
    return path.resolve(fileURLToPath(u)) === path.resolve(expected.file);
  } catch {
    return false;
  }
}

const commandOf = (a: AuthSpec | undefined) => (a?.type === 'command' ? [a.commandVar] : []);

/// The secret names a project runs as commands.
export function commandVarsOf(p: Pick<Project, 'envs' | 'tools'>): string[] {
  return [...new Set([...p.envs.flatMap((e) => commandOf(e.auth)), ...p.tools.flatMap((t) => commandOf(t.auth))])];
}

export interface StdioStart {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

/// Only the fields a stdio start has, each the type it must be — or null.
export function stdioStart(req: unknown): StdioStart | null {
  const r = req as Record<string, unknown>;
  if (!r || typeof r.command !== 'string' || !r.command.trim()) return null;
  if (!Array.isArray(r.args) || !r.args.every((a) => typeof a === 'string')) return null;
  if (r.cwd !== undefined && typeof r.cwd !== 'string') return null;
  if (r.env !== undefined && (typeof r.env !== 'object' || r.env === null || !Object.values(r.env).every((v) => typeof v === 'string'))) return null;
  return { command: r.command, args: [...(r.args as string[])], ...(r.cwd ? { cwd: r.cwd as string } : {}), ...(r.env && Object.keys(r.env).length ? { env: { ...(r.env as Record<string, string>) } } : {}) };
}

/// How a stdio server start is remembered once approved: all of it.
export const stdioKey = (s: StdioStart) => JSON.stringify([s.command, s.args, s.cwd ?? '', Object.entries(s.env ?? {}).sort(([a], [b]) => a.localeCompare(b))]);

/// The start, as the person is asked to approve it.
export function describeStdio(s: StdioStart, defaultCwd: string): string {
  const env = Object.entries(s.env ?? {}).map(([k, v]) => `   ${k}=${v}`);
  return [`Command: ${s.command}`, `Arguments: ${s.args.length ? s.args.map((a) => JSON.stringify(a)).join(' ') : '(none)'}`, `Folder: ${s.cwd ?? defaultCwd}`, ...(env.length ? ['Environment:', ...env] : [])].join('\n');
}

/// A file's problem, without the file's bytes: JSON.parse quotes them.
export function publicError(e: unknown, file: string): string {
  const msg = e instanceof Error ? e.message : String(e);
  const name = path.basename(file);
  if (/not valid JSON|JSON at position|Unexpected (token|end)/i.test(msg)) return `${name} isn’t valid JSON.`;
  if (/^Cannot read /.test(msg)) return `Can’t read ${name}.`;
  return msg;
}

/// The plain text of a project's review, for the native dialog.
export function trustDetail(summary: TrustSummary): string {
  const lines = summary.envs.map((e) => `• ${e.name} → ${e.host}\n   ${e.signIn}${e.secrets.length ? ` · reads ${e.secrets.join(', ')}` : ''}${e.borrowed ? ` · borrows ${e.borrowed}’s sign-in` : ''}`);
  if (summary.warnings.length) lines.push('', 'Worth a second look:', ...summary.warnings.map((w) => `• ${w}`));
  return lines.join('\n');
}
