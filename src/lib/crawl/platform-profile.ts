import { lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** Platforms with a logged-in persistent browser profile on disk. */
export type CrawlPlatform = 'xiaohongshu' | 'douyin' | 'zhihu' | 'twitter';

/**
 * Host suffixes that belong to a platform. Matched on label boundaries so
 * `xiaohongshu.com.example.com` cannot inherit the logged-in profile.
 */
const PLATFORM_HOSTS: ReadonlyArray<{
  platform: CrawlPlatform;
  hosts: readonly string[];
}> = [
  { platform: 'xiaohongshu', hosts: ['xiaohongshu.com', 'xhslink.com'] },
  { platform: 'douyin', hosts: ['douyin.com'] },
  { platform: 'zhihu', hosts: ['zhihu.com'] },
  { platform: 'twitter', hosts: ['x.com', 'twitter.com'] },
];

/** Default root when the caller does not inject one (dev machine, tests inject tmp). */
export function browserRoot(home: string = homedir()): string {
  return path.join(home, '.demandx', 'browser');
}

/**
 * Which platform owns this URL, if any. Search results point at articles on
 * many sites, so an unmatched host is normal and must fall back, not throw.
 */
export function platformForUrl(url: string): CrawlPlatform | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
  if (host === '') return null;

  for (const { platform, hosts } of PLATFORM_HOSTS) {
    if (hosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
      return platform;
    }
  }
  return null;
}

export interface ProfileDirOptions {
  /** Root that holds one directory per platform. */
  baseDir?: string;
  /** Profile for URLs that belong to no platform (`CRAWL_PROFILE_DIR`). */
  fallback?: string;
}

/**
 * The persistent profile a URL should be crawled with. A platform URL uses the
 * same directory `pnpm crawl:login <platform>` created, so a manual login is
 * actually reused; everything else uses the generic pipeline profile.
 */
export function profileDirFor(url: string, options: ProfileDirOptions = {}): string {
  const baseDir = options.baseDir ?? browserRoot();
  const platform = platformForUrl(url);
  if (platform !== null) return path.join(baseDir, platform);
  return options.fallback ?? path.join(baseDir, 'pipeline');
}


/** Login page per platform; the login script falls back to these. */
/**
 * Chrome writes `SingletonLock` while a browser owns the profile. Launching a
 * second persistent context then either fails or piles about:blank tabs into
 * the running window, so callers check this before launching.
 *
 * The lock is a symlink to `<host>-<pid>`; a crash (or SIGKILL) leaves it
 * behind with a dead pid, which would otherwise disable the platform forever.
 */
export function isProfileLocked(profileDir: string): boolean {
  const lock = path.join(profileDir, 'SingletonLock');
  // Chrome's lock is a symlink to `host-pid` (a dangling target), so
  // `existsSync` would follow it and report false for a perfectly live lock.
  try {
    lstatSync(lock);
  } catch {
    return false;
  }
  let pid: number | null = null;
  try {
    const target = readlinkSync(lock);
    const parsed = Number(target.slice(target.lastIndexOf('-') + 1));
    if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
  } catch {
    // Not a symlink: treat it as a live lock rather than deleting an unknown file.
    return true;
  }
  if (pid === null) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return true;
  }
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      unlinkSync(path.join(profileDir, name));
    } catch {
      // Already gone or owned by another user; the next launch reports it.
    }
  }
  return false;
}

/** The process Chrome recorded in `SingletonLock`, if the file says anything. */
export function profileLockHolder(profileDir: string): { pid: number } | null {
  try {
    const target = readlinkSync(path.join(profileDir, 'SingletonLock'));
    const pid = Number(target.slice(target.lastIndexOf('-') + 1));
    return Number.isInteger(pid) && pid > 0 ? { pid } : null;
  } catch {
    return null;
  }
}

/**
 * Close the browser that holds a profile.
 *
 * A headed search or login window that outlives its scan (a killed server, a
 * crash) keeps `SingletonLock` alive, and `isProfileLocked` then skips that
 * platform on every later scan. Measured: three profiles were held by Chrome
 * processes two days old, so 知乎 / 小红书 / X silently contributed nothing to
 * every radar round while the UI only showed 抖音's selector warning.
 *
 * The PID comes from a file, so it is verified twice before any signal: the
 * caller passes the profile directory the holder must appear in, and the process
 * must still be running. A recycled PID is refused rather than killed.
 */
export async function releaseProfileLock(
  profileDir: string,
): Promise<{ ok: true; pid: number } | { ok: false; reason: string }> {
  const holder = profileLockHolder(profileDir);
  if (holder === null) return { ok: false, reason: '没有找到占用该档案的进程' };

  const { execFile } = await import('node:child_process');
  const command = await new Promise<string | null>((resolve) => {
    execFile('ps', ['-p', String(holder.pid), '-o', 'command='], (error, stdout) => {
      resolve(error === null ? stdout : null);
    });
  });
  if (command === null) return { ok: false, reason: `进程 ${holder.pid} 已不在运行` };
  // Chrome always receives `--user-data-dir=<profileDir>`; anything else wearing
  // this pid is a different program and must not be touched.
  if (!command.includes(profileDir)) {
    return { ok: false, reason: `进程 ${holder.pid} 不是这个档案的浏览器，未结束` };
  }

  try {
    process.kill(holder.pid, 'SIGTERM');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') return { ok: false, reason: `结束进程 ${holder.pid} 失败（${code ?? 'unknown'}）` };
  }

  // Chrome releases the lock on exit; give it a moment, then report honestly.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((done) => setTimeout(done, 250));
    if (!isProfileLocked(profileDir)) return { ok: true, pid: holder.pid };
  }
  return { ok: false, reason: `进程 ${holder.pid} 收到了结束信号但仍占用档案` };
}

/**
 * Where the login window opens. A platform's *login entry*, not its home page:
 * the home feed loads for guests too, so the operator could browse for minutes,
 * close the window, and still have no session — measured on 小红书, whose /explore
 * renders without ever setting `a1`/`web_session` when it decides to challenge.
 */
export const PLATFORM_LOGIN_URLS: Readonly<Record<string, string>> = {
  xiaohongshu: 'https://www.xiaohongshu.com/login',
  douyin: 'https://www.douyin.com/?recommend=1',
  zhihu: 'https://www.zhihu.com/signin',
  twitter: 'https://x.com/i/flow/login',
};
