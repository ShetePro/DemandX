import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PlatformCard } from './platform-card';

const mocks = vi.hoisted(() => ({
  startLoginAction: vi.fn(),
  checkLoginAction: vi.fn(),
  getSessionStatusAction: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('./actions', () => ({
  startLoginAction: mocks.startLoginAction,
  checkLoginAction: mocks.checkLoginAction,
  getSessionStatusAction: mocks.getSessionStatusAction,
}));

vi.mock('sonner', () => ({ toast: mocks.toast }));

const STATUS = {
  platform: 'xiaohongshu',
  state: 'active' as const,
  profileDir: '/tmp/profile',
  lastUsedAt: new Date(Date.now() - 60_000),
  locked: false,
};

describe('PlatformCard login polling', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.startLoginAction.mockReset();
    mocks.checkLoginAction.mockReset();
    mocks.getSessionStatusAction.mockReset();
  });

  it('decides from the cookie check after the window closes, not from mtime', async () => {
    // Regression: the old poll treated the directory mtime as success, so the
    // card said 「可以关闭登录窗口」 the moment Chrome launched — before any login.
    mocks.startLoginAction.mockResolvedValue({ ok: true, value: { started: true } });
    mocks.getSessionStatusAction
      .mockResolvedValueOnce({ ok: true, value: { ...STATUS, locked: true } })
      .mockResolvedValue({ ok: true, value: { ...STATUS, locked: false } });
    mocks.checkLoginAction.mockResolvedValue({
      ok: true,
      value: { platform: 'xiaohongshu', state: 'logged-in', found: ['web_session'] },
    });

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<PlatformCard status={STATUS} />);

    await user.click(screen.getByRole('button', { name: '重新登录' }));
    await waitFor(() => expect(mocks.startLoginAction).toHaveBeenCalledWith('xiaohongshu'));

    await vi.advanceTimersByTimeAsync(3_000);
    expect(await screen.findByText(/登录窗口进行中/)).toBeTruthy();
    expect(screen.queryByText(/可以关闭登录窗口/)).toBeNull();

    await vi.advanceTimersByTimeAsync(3_000);
    await waitFor(() => expect(mocks.checkLoginAction).toHaveBeenCalled());
    expect(await screen.findByText(/已登录（cookie：web_session）/)).toBeTruthy();
  });

  it('says the window opened the site but never logged in', async () => {
    mocks.startLoginAction.mockResolvedValue({ ok: true, value: { started: true } });
    mocks.getSessionStatusAction
      .mockResolvedValueOnce({ ok: true, value: { ...STATUS, locked: true } })
      .mockResolvedValue({ ok: true, value: { ...STATUS, locked: false } });
    mocks.checkLoginAction.mockResolvedValue({
      ok: true,
      value: {
        platform: 'xiaohongshu',
        state: 'logged-out',
        found: [],
        seen: ['acw_tc'],
      },
    });

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<PlatformCard status={STATUS} />);

    await user.click(screen.getByRole('button', { name: '重新登录' }));
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(await screen.findByText(/只有访客 cookie（acw_tc）/)).toBeTruthy();
  });

  it('does not claim a login window when none opened', async () => {
    mocks.startLoginAction.mockResolvedValue({ ok: true, value: { started: true } });
    mocks.getSessionStatusAction.mockResolvedValue({
      ok: true,
      value: { ...STATUS, lastUsedAt: null, locked: false },
    });

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<PlatformCard status={STATUS} />);

    await user.click(screen.getByRole('button', { name: '重新登录' }));
    await vi.advanceTimersByTimeAsync(3_000);

    expect(screen.queryByText(/登录窗口进行中/)).toBeNull();
    expect(mocks.checkLoginAction).not.toHaveBeenCalled();
  });

  it('flips to 已登录 while the window is still open, from the cookie store', async () => {
    // Live: douyin was logged in but the card sat at 等待登录 until the window
    // closed. Reading the store mid-session is what makes this immediate.
    mocks.startLoginAction.mockResolvedValue({ ok: true, value: { started: true } });
    mocks.getSessionStatusAction.mockResolvedValue({
      ok: true,
      value: { ...STATUS, platform: 'douyin', locked: true },
    });
    mocks.checkLoginAction.mockResolvedValue({
      ok: true,
      value: {
        platform: 'douyin',
        state: 'logged-in',
        found: ['sessionid'],
        source: 'profile-db',
      },
    });

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<PlatformCard status={{ ...STATUS, platform: 'douyin' }} />);

    await user.click(screen.getByRole('button', { name: '重新登录' }));
    await vi.advanceTimersByTimeAsync(3_000);

    expect(await screen.findByText(/已登录（cookie：sessionid）/)).toBeTruthy();
    expect(await screen.findByText(/可以关闭登录窗口了/)).toBeTruthy();
    expect(screen.queryByText(/等待登录/)).toBeNull();
  });
});
