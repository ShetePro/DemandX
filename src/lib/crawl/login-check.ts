import { readCookieNames, type CookieRow } from './cookie-store';
import { isProfileLocked } from './platform-profile';

/**
 * Real login state, read from the persistent profile's cookies. Only cookie
 * *names* are inspected — values stay inside the browser profile and are never
 * logged or returned.
 */
export const AUTH_COOKIE_NAMES: Readonly<Record<string, readonly string[]>> = {
  xiaohongshu: ['web_session'],
  douyin: ['sessionid', 'sessionid_ss', 'sid_tt'],
  zhihu: ['z_c0'],
  twitter: ['auth_token'],
};

/**
 * The registrable domain a platform's cookies live on. Used only to report what
 * the profile *does* contain when the auth cookie is missing: "只看到 acw_tc"
 * (never rendered the site) and "看到 a1/webId 但没有 web_session" (visited but
 * logged out) need different fixes, and both used to read as 未检测到.
 */
const PLATFORM_COOKIE_DOMAIN: Readonly<Record<string, string>> = {
  xiaohongshu: 'xiaohongshu.com',
  douyin: 'douyin.com',
  zhihu: 'zhihu.com',
  twitter: 'x.com',
};

export type LoginState = 'logged-in' | 'logged-out' | 'unknown';

/** How an answer was obtained; the UI uses it to decide whether to poll again. */
export type LoginCheckSource = 'profile-db' | 'browser';

export interface LoginCheck {
  platform: string;
  state: LoginState;
  /** Cookie names that prove a session; never their values. */
  found: string[];
  /**
   * Other cookies the profile holds for this platform (访客 cookie). `[]` with
   * an empty `found` means the site was never rendered in this profile.
   */
  seen?: string[];
  /**
   * `profile-db` is a read-only query of the cookie store and works while the
   * login window is open; `browser` opens the profile and can only run once the
   * window closed.
   */
  source?: LoginCheckSource;
  /** Set when neither path could answer (locked profile, no readable store). */
  message?: string;
}

export interface CookieLike {
  name: string;
  value: string;
  /** e.g. `.xiaohongshu.com`; absent in tests that only fake names. */
  domain?: string;
}

export interface LoginContextLike {
  cookies(): Promise<CookieLike[]>;
  close(): Promise<void>;
}

export type LaunchForLoginCheck = (profileDir: string) => Promise<LoginContextLike>;

export interface DetectLoginOptions {
  /** Injected in tests. */
  launch?: LaunchForLoginCheck;
  /** Injected in tests; production reads the profile's SQLite store. */
  readCookies?: (profileDir: string) => Promise<CookieRow[] | null>;
  /** Injected in tests; production probes Chrome's SingletonLock. */
  isLocked?: (profileDir: string) => boolean;
}

async function launchHeadless(profileDir: string): Promise<LoginContextLike> {
  const { chromium } = await import('@playwright/test');
  const options = {
    headless: true,
    args: ['--disable-blink-features=AutomationControlled'],
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  };
  try {
    return await chromium.launchPersistentContext(profileDir, {
      ...options,
      channel: (process.env.CRAWL_BROWSER_CHANNEL?.trim() || 'chrome') as 'chrome',
    });
  } catch {
    return chromium.launchPersistentContext(profileDir, options);
  }
}

/** Decide from names alone; shared by the DB read and the browser read. */
function classify(
  platform: string,
  cookies: readonly { name: string; domain?: string }[],
  source: LoginCheckSource,
): LoginCheck {
  const expected = AUTH_COOKIE_NAMES[platform] ?? [];
  const names = new Set(cookies.map((cookie) => cookie.name));
  const found = expected.filter((name) => names.has(name));
  const domain = PLATFORM_COOKIE_DOMAIN[platform];
  const seen = [
    ...new Set(
      cookies
        .filter((cookie) => {
          if (found.includes(cookie.name)) return false;
          if (cookie.domain === undefined || domain === undefined) return false;
          const host = cookie.domain.replace(/^\./, '');
          return host === domain || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`);
        })
        .map((cookie) => cookie.name),
    ),
  ];
  return {
    platform,
    state: found.length > 0 ? 'logged-in' : 'logged-out',
    found,
    seen,
    source,
  };
}

/**
 * Real login state.
 *
 * Prefers a read-only query of the profile's SQLite cookie store: it is instant,
 * has no side effects, and keeps working while the login window is open — the
 * moment the operator actually wants the answer. Only when that store cannot be
 * read does it open the profile in a headless browser, which must not happen
 * while another Chrome owns the profile (two processes on one
 * `--user-data-dir` is how a session gets clobbered).
 */
export async function detectLogin(
  profileDir: string,
  platform: string,
  options: DetectLoginOptions = {},
): Promise<LoginCheck> {
  if (AUTH_COOKIE_NAMES[platform] === undefined) {
    return { platform, state: 'unknown', found: [], message: '没有该平台的登录判定规则' };
  }

  const readCookies = options.readCookies ?? readCookieNames;
  const isLocked = options.isLocked ?? isProfileLocked;
  const launch = options.launch ?? launchHeadless;

  const rows = await readCookies(profileDir).catch(() => null);
  if (rows !== null) {
    return classify(
      platform,
      rows.map((row) => ({ name: row.name, domain: row.host })),
      'profile-db',
    );
  }

  if (isLocked(profileDir)) {
    return {
      platform,
      state: 'unknown',
      found: [],
      message: '登录窗口还开着，且无法直接读取 cookie 库：关闭窗口后再检测',
    };
  }

  let context: LoginContextLike | null = null;
  try {
    context = await Promise.race([
      launch(profileDir),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('启动浏览器超时')), 20_000);
      }),
    ]);
    const cookies = await context.cookies();
    return classify(platform, cookies, 'browser');
  } catch (error) {
    return {
      platform,
      state: 'unknown',
      found: [],
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await context?.close().catch(() => undefined);
  }
}

/**
 * Cookie-store-only peek: same verdict as `detectLogin` when the store is
 * readable, `null` otherwise. Never opens a browser, so it is safe to run while
 * rendering a page (a page load must not start Chrome).
 */
export async function peekLogin(
  profileDir: string,
  platform: string,
): Promise<LoginCheck | null> {
  if (AUTH_COOKIE_NAMES[platform] === undefined) return null;
  const rows = await readCookieNames(profileDir).catch(() => null);
  if (rows === null) return null;
  return classify(
    platform,
    rows.map((row) => ({ name: row.name, domain: row.host })),
    'profile-db',
  );
}
