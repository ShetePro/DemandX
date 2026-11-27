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
  /** Set when the profile could not be opened (e.g. the login window owns it). */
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

/**
 * A profile already open elsewhere cannot be checked safely: two Chrome
 * processes on one `--user-data-dir` is how a session gets clobbered, and the
 * operator is most likely to click 检测 while the login window is still open.
 */
export async function detectLogin(
  profileDir: string,
  platform: string,
  launch: LaunchForLoginCheck = launchHeadless,
  isLocked: (dir: string) => boolean = isProfileLocked,
): Promise<LoginCheck> {
  const expected = AUTH_COOKIE_NAMES[platform];
  if (expected === undefined) {
    return { platform, state: 'unknown', found: [], message: '没有该平台的登录判定规则' };
  }
  if (isLocked(profileDir)) {
    return {
      platform,
      state: 'unknown',
      found: [],
      message: '登录窗口还开着：请关闭窗口后再检测',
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
    };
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
