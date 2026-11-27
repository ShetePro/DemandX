import { describe, expect, it } from 'vitest';

import { detectLogin, type LoginContextLike } from './login-check';

function context(
  cookies: string[] | { name: string; domain?: string }[],
): LoginContextLike & { closed: boolean } {
  const list = cookies.map((item) =>
    typeof item === 'string' ? { name: item, value: 'secret' } : { ...item, value: 'secret' },
  );
  const state = {
    closed: false,
    async cookies() {
      return list;
    },
    async close() {
      state.closed = true;
    },
  };
  return state;
}

describe('detectLogin', () => {
  it('reports a logged-in session from an auth cookie name', async () => {
    const ctx = context(['web_session', 'a1']);
    const result = await detectLogin('/tmp/profile', 'xiaohongshu', {
      // No readable store: force the browser path.
      readCookies: async () => null,
      launch: async () => ctx,
    });

    expect(result).toMatchObject({
      platform: 'xiaohongshu',
      state: 'logged-in',
      found: ['web_session'],
    });
    expect(result.found.join()).not.toContain('secret');
    expect(ctx.closed).toBe(true);
  });

  it('reports logged-out when the auth cookie is absent', async () => {
    const result = await detectLogin('/tmp/profile', 'zhihu', {
      readCookies: async () => null,
      launch: async () => context(['a1']),
    });
    expect(result).toMatchObject({ state: 'logged-out', found: [] });
  });

  it('treats an unopenable profile as unknown, not logged out', async () => {
    const result = await detectLogin('/tmp/profile', 'twitter', {
      readCookies: async () => null,
      launch: async () => {
        throw new Error('profile is in use');
      },
    });
    expect(result.state).toBe('unknown');
    expect(result.message).toContain('profile is in use');
  });

  it('refuses a platform without a cookie rule', async () => {
    const result = await detectLogin('/tmp/profile', 'example', {
      readCookies: async () => null,
      launch: async () => context([]),
    });
    expect(result.state).toBe('unknown');
  });

  it('refuses to launch while the login window still owns the profile', async () => {
    // Live: the operator clicks 检测 while the window is open; a second Chrome
    // on one --user-data-dir is how a session gets clobbered.
    let launched = false;
    const result = await detectLogin('/tmp/profile', 'xiaohongshu', {
      readCookies: async () => null,
      isLocked: () => true,
      launch: async () => {
        launched = true;
        return context(['web_session']);
      },
    });

    expect(result.state).toBe('unknown');
    expect(result.message).toContain('关闭窗口');
    expect(launched).toBe(false);
  });

  it('reports the visitor cookies it did see, so "visited but logged out" is visible', async () => {
    const result = await detectLogin('/tmp/profile', 'xiaohongshu', {
      readCookies: async () => null,
      launch: async () =>
        context([
          { name: 'a1', domain: '.xiaohongshu.com' },
          { name: 'webId', domain: '.xiaohongshu.com' },
          { name: 'acw_tc', domain: 'so.xiaohongshu.com' },
          { name: 'other', domain: '.example.com' },
        ]),
    });

    expect(result.state).toBe('logged-out');
    expect(result.found).toEqual([]);
    expect(result.seen).toEqual(['a1', 'webId', 'acw_tc']);
  });

  it('reports an empty seen list when the profile holds no cookie for the site', async () => {
    const result = await detectLogin('/tmp/profile', 'xiaohongshu', {
      readCookies: async () => null,
      launch: async () => context([]),
    });

    // Nothing at all: the window never opened this site, which is a different
    // fix from "opened it as a guest".
    expect(result.state).toBe('logged-out');
    expect(result.seen).toEqual([]);
  });

  it('answers from the cookie store while the login window is still open', async () => {
    // Live: douyin was logged in and the card sat at 「等待登录」 because the
    // browser-based check refuses to run until the window closes.
    let launched = false;
    const result = await detectLogin('/tmp/profile', 'douyin', {
      readCookies: async () => [
        { host: '.douyin.com', name: 'sessionid' },
        { host: '.douyin.com', name: 'ttwid' },
      ],
      isLocked: () => true,
      launch: async () => {
        launched = true;
        return context([]);
      },
    });

    expect(result.state).toBe('logged-in');
    expect(result.found).toEqual(['sessionid']);
    expect(result.source).toBe('profile-db');
    expect(launched).toBe(false);
  });

  it('falls back to the browser only when the store is unreadable', async () => {
    const result = await detectLogin('/tmp/profile', 'zhihu', {
      readCookies: async () => null,
      isLocked: () => false,
      launch: async () => context([{ name: 'z_c0', domain: '.zhihu.com' }]),
    });

    expect(result.state).toBe('logged-in');
    expect(result.source).toBe('browser');
  });
});
