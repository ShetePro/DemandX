import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** One cookie's identity: host and name. Values are never selected. */
export interface CookieRow {
  host: string;
  name: string;
}

/**
 * Read cookie *names* straight from the profile's SQLite store.
 *
 * The browser-based check cannot run while the login window is open — two
 * Chrome processes on one `--user-data-dir` is how a session gets clobbered —
 * and waiting for the window to close is exactly the wrong moment to tell the
 * operator "已登录". Chrome writes cookies to disk as they are set, so a
 * read-only query can answer mid-session.
 *
 * Only `host_key` and `name` are selected: values stay on disk. Returns `null`
 * when the store cannot be read (no sqlite available, schema change, lock), so
 * the caller can fall back to opening the profile in a browser.
 */
export async function readCookieNames(profileDir: string): Promise<CookieRow[] | null> {
  const candidates = [
    path.join(profileDir, 'Default', 'Network', 'Cookies'),
    path.join(profileDir, 'Default', 'Cookies'),
  ];
  const file = candidates.find((candidate) => existsSync(candidate));
  if (file === undefined) return null;

  const rows = (await readWithCli(file)) ?? (await readWithNodeSqlite(file));
  return rows;
}

/** `sqlite3 -readonly` is present on stock macOS and most Linux images. */
async function readWithCli(file: string): Promise<CookieRow[] | null> {
  try {
    const { stdout } = await run(
      'sqlite3',
      ['-readonly', '-json', `file:${file}?mode=ro`, 'select host_key as host, name from cookies'],
      { timeout: 2_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const parsed: unknown = JSON.parse(stdout === '' ? '[]' : stdout);
    if (!Array.isArray(parsed)) return null;
    return parsed.flatMap((row) => {
      if (typeof row !== 'object' || row === null) return [];
      const { host, name } = row as { host?: unknown; name?: unknown };
      if (typeof host !== 'string' || typeof name !== 'string') return [];
      return [{ host, name }];
    });
  } catch {
    return null;
  }
}

/**
 * `node:sqlite` (Node ≥ 22.5) needs no external binary. It prints a one-time
 * ExperimentalWarning; the CLI is tried first so the common path stays quiet.
 */
async function readWithNodeSqlite(file: string): Promise<CookieRow[] | null> {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare('select host_key as host, name from cookies').all();
      return rows.flatMap((row) => {
        const { host, name } = row as { host?: unknown; name?: unknown };
        if (typeof host !== 'string' || typeof name !== 'string') return [];
        return [{ host, name }];
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
