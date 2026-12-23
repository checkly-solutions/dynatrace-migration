/**
 * Resolves the migration's output root: `./checkly-migrated/<account-name>/`.
 *
 * Account name resolution order:
 *   1. CHECKLY_ACCOUNT_NAME env var
 *   2. `.account-name` cache file at repo root
 *   3. Interactive prompt (writes the cache so subsequent steps don't re-prompt)
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const CACHE_FILE = path.resolve(process.cwd(), '.account-name');
const BASE_DIR = path.resolve(process.cwd(), 'checkly-migrated');

let cachedAccountName: string | null = null;

export async function getAccountName(): Promise<string> {
  if (cachedAccountName) return cachedAccountName;

  const fromEnv = process.env.CHECKLY_ACCOUNT_NAME?.trim();
  if (fromEnv) {
    cachedAccountName = fromEnv;
    return fromEnv;
  }

  if (existsSync(CACHE_FILE)) {
    const fromCache = readFileSync(CACHE_FILE, 'utf-8').trim();
    if (fromCache) {
      cachedAccountName = fromCache;
      return fromCache;
    }
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => {
    rl.question('CHECKLY_ACCOUNT_NAME not set. Enter account slug (e.g. wiley): ', resolve);
  });
  rl.close();

  const name = answer.trim();
  if (!name) {
    throw new Error('Account name cannot be empty — set CHECKLY_ACCOUNT_NAME in .env or type a value when prompted.');
  }
  writeFileSync(CACHE_FILE, name + '\n', 'utf-8');
  cachedAccountName = name;
  return name;
}

export async function getOutputRoot(): Promise<string> {
  const name = await getAccountName();
  const root = path.join(BASE_DIR, name);
  mkdirSync(root, { recursive: true });
  return root;
}

export async function getExportsDir(): Promise<string> {
  const dir = path.join(await getOutputRoot(), 'exports');
  mkdirSync(dir, { recursive: true });
  return dir;
}
