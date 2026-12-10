import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = join(homedir(), 'Library/Application Support/ReaderInbox');
export const MAG_DIR = join(HOME, 'mag');

const config = JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8'));

export async function inbox(path, options = {}) {
  const res = await fetch(new URL(path, config.inbox), {
    ...options,
    headers: { ...options.headers, Authorization: `Bearer ${config.key}` },
  });
  if (!res.ok) throw new Error(`${path.split('?')[0]} answered ${res.status}: ${await res.text()}`);
  return res;
}
