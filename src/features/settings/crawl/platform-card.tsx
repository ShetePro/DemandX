'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { SessionState, SessionStatus } from '@/lib/crawl/session-status';
import { cn } from '@/lib/utils/cn';
import { formatRelativeTime } from '@/lib/utils/format';

import type { LoginCheck } from '@/lib/crawl/login-check';

import {
  checkLoginAction,
  getSessionStatusAction,
  releaseProfileAction,
  startLoginAction,
} from './actions';
import { PLATFORM_LABELS } from './platforms';

const STATE_LABEL: Readonly<Record<SessionState, string>> = {
  active: '近期使用',
  stale: '较久未用',
  missing: '无会话目录',
};

const STATE_TONE: Readonly<Record<SessionState, 'success' | 'warning' | 'neutral'>> = {
  active: 'success',
  stale: 'warning',
  missing: 'neutral',
};

const POLL_INTERVAL_MS = 3000;
/** ~10 minutes: long enough to finish a login, short enough to stop a dead poll. */
const MAX_POLLS = 200;

export interface PlatformCardProps {
  status: SessionStatus;
  /** Verdict from the cookie store, rendered before any click. */
  initialLogin?: LoginCheck | null;
  /** Direct link, used when the spawned browser window cannot open. */
  loginUrl?: string | undefined;
}

/**
 * One platform's session directory. The badge reads only the directory mtime;
 * "recently active" deliberately does not claim "logged in", because a
 * directory can be touched by a launch that never completed a login.
 */
export function PlatformCard({
  status: initialStatus,
  initialLogin = null,
  loginUrl,
}: PlatformCardProps) {
  const { platform } = initialStatus;
  const label = PLATFORM_LABELS[platform] ?? platform;

  const [status, setStatus] = useState(initialStatus);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [login, setLogin] = useState<LoginCheck | null>(initialLogin);

  const check = useCallback(async (): Promise<LoginCheck | null> => {
    setChecking(true);
    try {
      const result = await checkLoginAction(platform);
      const value: LoginCheck = result.ok
        ? result.value
        : { platform, state: 'unknown', found: [], message: result.message };
      setLogin(value);
      return value;
    } finally {
      setChecking(false);
    }
  }, [platform]);

  /**
   * A profile can be held by a browser that outlived its scan (a killed server,
   * a crashed window). The card says who holds it, and this ends that process
   * after the action re-checks that it really is this profile's Chrome.
   */
  async function release() {
    setMessage(null);
    setChecking(true);
    try {
      const result = await releaseProfileAction(platform);
      if (!result.ok) {
        setMessage(result.message);
        toast.error(result.message);
        return;
      }
      const refreshed = await getSessionStatusAction(platform);
      if (refreshed.ok) setStatus(refreshed.value);
      setMessage(`已结束占用该档案的浏览器（pid ${result.value.pid}），现在可以扫描或重新登录。`);
      toast.success(`已释放 ${label} 的档案`);
    } finally {
      setChecking(false);
    }
  }

  async function start() {
    setMessage(null);
    setPending(true);

    const result = await startLoginAction(platform);
    if (!result.ok) {
      setPending(false);
      setMessage(result.message);
      toast.error(result.message);
      return;
    }
    toast.success(`已打开 ${label} 登录窗口`);
  }

  useEffect(() => {
    if (!pending) return;

    let polls = 0;
    let cancelled = false;
    let sawWindow = false;
    const startedAt = Date.now();

    const timer = setInterval(() => {
      polls += 1;
      void (async () => {
        const result = await getSessionStatusAction(platform);
        if (cancelled) return;
        if (!result.ok) return;

        setStatus(result.value);
        // The lock is the only proof the window exists; the directory mtime
        // changes the moment Chrome launches, which is why this used to say
        // 「可以关闭登录窗口」 before anything was logged in.
        if (result.value.locked) {
          sawWindow = true;
          // A cookie-store read works mid-session, so the card can flip to
          // 已登录 the moment the session lands instead of waiting for a window
          // the operator has no reason to close yet. A browser-based check
          // cannot run here — don't hammer it every 3s.
          const live = await check();
          if (live?.source !== 'profile-db') {
            setMessage('登录窗口进行中，完成登录后关闭窗口即可。');
            return;
          }
          if (live.state === 'logged-in') {
            setPending(false);
            setMessage('已检测到登录凭据，现在可以关闭登录窗口了。');
            return;
          }
          setMessage('登录窗口进行中：完成登录后这里会自动变成「已登录」。');
          return;
        }

        const touched = result.value.lastUsedAt !== null && result.value.lastUsedAt.getTime() >= startedAt;
        if (!sawWindow && !touched) {
          if (polls >= MAX_POLLS) {
            setPending(false);
            setMessage('没有检测到登录窗口，也没有新的会话写入；请确认窗口是否打开。');
          }
          return;
        }

        // Window is gone: the verdict comes from the cookies, not from mtime.
        setPending(false);
        setMessage(null);
        await check();
      })();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pending, platform, label, check]);

  return (
    <li className="flex flex-col gap-2 rounded-xl border border-border bg-surface p-4 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-fg">{label}</h3>
        <Badge tone={STATE_TONE[status.state]}>{STATE_LABEL[status.state]}</Badge>
      </div>

      <p className="text-[11px] text-muted" title={status.profileDir}>
        目录 ~/.demandx/browser/{platform}
      </p>
      <p className="text-[11px] text-faint">
        最近更新：
        {status.lastUsedAt ? formatRelativeTime(new Date(status.lastUsedAt)) : '从未'}
      </p>

      <div className="mt-1 flex items-center gap-2">
        <Button size="sm" onClick={() => void start()} disabled={pending}>
          {pending ? '等待登录…' : status.state === 'missing' ? '去登录' : '重新登录'}
        </Button>
        {pending ? (
          <span className="text-[11px] text-muted">登录后自动刷新</span>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void check()}
          // Checking while the window owns the profile means a second Chrome on
          // the same --user-data-dir; the answer would be a guess.
          disabled={checking || status.locked}
          title={status.locked ? '登录窗口还开着，关闭后再检测' : undefined}
        >
          {checking ? '检测中…' : '检测登录'}
        </Button>
        {loginUrl !== undefined ? (
          <a
            href={loginUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-accent underline-offset-2 hover:underline"
          >
            窗口打不开？手动打开
          </a>
        ) : null}
      </div>

      {login ? (
        <p
          role="status"
          className={cn(
            'text-[11px]',
            login.state === 'logged-in'
              ? 'text-success'
              : login.state === 'logged-out'
                ? 'text-warning'
                : 'text-muted',
          )}
        >
          {login.state === 'logged-in'
            ? `已登录（cookie：${login.found.join(', ')}）`
            : login.state === 'logged-out'
              ? login.seen !== undefined && login.seen.length > 0
                ? `未检测到登录 cookie，档案里只有访客 cookie（${login.seen.slice(0, 4).join(', ')}）：说明窗口打开过但没有完成登录`
                : '未检测到任何该站点的 cookie：登录窗口没有真正打开过这个网站'
              : `无法检测：${login.message ?? '浏览器配置被占用'}`}
        </p>
      ) : null}

      {status.locked ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning-soft px-2.5 py-1.5">
          <span className="text-[11px] text-warning">
            {status.holderPid === undefined
              ? '浏览器正在占用这个档案，扫描会跳过该平台'
              : `进程 ${status.holderPid} 仍占用这个档案，扫描会跳过该平台`}
          </span>
          <Button size="sm" variant="ghost" onClick={() => void release()} disabled={checking}>
            {checking ? '处理中…' : '结束占用进程'}
          </Button>
        </div>
      ) : null}

      {message ? (
        <p role="status" className="text-[11px] text-muted">
          {message}
        </p>
      ) : null}

      {pending ? (
        <p className="text-[11px] text-faint">
          窗口一直是空白？把 ~/.demandx/logs/login-{platform}.log 发给我排查。
        </p>
      ) : null}
    </li>
  );
}
