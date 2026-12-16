// overapi's own version, read from package.json so a release bumps it in one
// place. The path holds from src/core, dist/core and inside the packaged app.

import fs from 'node:fs';
import path from 'node:path';

function read(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8')) as { version?: string };
    return pkg.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export const VERSION = read();
