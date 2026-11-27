import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const unref = vi.fn();
  const on = vi.fn();
  const spawn = vi.fn(() => ({ unref, on }));
  return { spawn, unref, on, isProfileLocked: vi.fn(() => false) };
});

// The real lock probe reads ~/.demandx, which makes this suite depend on
// whatever the operator happens to have open. Stub it: one test drives it.
vi.mock('@/lib/crawl/platform-profile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/crawl/platform-profile')>();
  return { ...actual, isProfileLocked: mocks.isProfileLocked };
});

// `cookie-store` imports `execFile` through the same module; keep it real so a
// partial mock does not break an unrelated import path.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: mocks.spawn };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

// The real store opens a database connection at import time; this suite only
// exercises the spawn boundary.
vi.mock('@/lib/settings/store', () => ({
  CRAWL_SETTINGS_KEY: 'crawl',
  DEFAULT_CRAWL_SETTINGS: {
    enabled: true,
    respectRobots: true,
    perHostConcurrency: 1,
    minDelayMs: 3000,
    maxDelayMs: 8000,
    maxPagesPerRun: 120,
    deadlineMinutes: 90,
  },
  crawlSettingsSchema: { safeParse: () => ({ success: false, error: { issues: [] } }) },
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}));

vi.mock('@/lib/runs/queue', () => ({ enqueueS1: vi.fn() }));

import { startLoginAction } from './actions';

beforeEach(() => {
  mocks.spawn.mockClear();
  mocks.unref.mockClear();
  mocks.on.mockClear();
  mocks.isProfileLocked.mockReset();
  mocks.isProfileLocked.mockReturnValue(false);
});

describe('startLoginAction', () => {
  it('spawns a detached login process and returns without waiting for it', async () => {
    const result = await startLoginAction('xiaohongshu');

    expect(result).toEqual({
      ok: true,
      value: {
        started: true,
        // The login entry, not the home feed: the feed loads for guests too.
        url: 'https://www.xiaohongshu.com/login',
        logPath: '~/.demandx/logs/login-xiaohongshu.log',
      },
    });
    expect(mocks.spawn).toHaveBeenCalledWith(
      'pnpm',
      ['crawl:login', 'xiaohongshu', 'https://www.xiaohongshu.com/login'],
      {
      cwd: process.cwd(),
      detached: true,
      stdio: 'ignore',
        env: process.env,
      },
    );
    expect(mocks.unref).toHaveBeenCalledTimes(1);
    // An unhandled 'error' event would crash the server process.
    expect(mocks.on).toHaveBeenCalledWith('error', expect.any(Function));
  });

  it('refuses a platform name that could escape the browser root', async () => {
    const result = await startLoginAction('../secrets');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('VALIDATION_FAILED');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('refuses to open a second window on a profile that is already open', async () => {
    // The script exits quietly in that case and the button still said 「已打开」.
    mocks.isProfileLocked.mockReturnValue(true);

    const result = await startLoginAction('xiaohongshu');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SESSION_LOCKED');
    expect(result.message).toContain('关闭旧窗口');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
