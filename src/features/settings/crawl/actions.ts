'use server';

import { spawn } from 'node:child_process';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import {
  isProfileLocked,
  PLATFORM_LOGIN_URLS,
  releaseProfileLock,
} from '@/lib/crawl/platform-profile';
import { detectLogin, type LoginCheck } from '@/lib/crawl/login-check';
import {
  platformProfileDir,
  readSessionStatus,
  type SessionStatus,
} from '@/lib/crawl/session-status';
import { enqueueS1 } from '@/lib/runs/queue';
import {
  CRAWL_SETTINGS_KEY,
  DEFAULT_CRAWL_SETTINGS,
  crawlSettingsSchema,
  getSetting,
  setSetting,
  type CrawlSettings,
} from '@/lib/settings/store';

const CRAWL_PATH = '/settings/crawl';

export type CrawlErrorCode =
  | 'VALIDATION_FAILED'
  | 'STORAGE_FAILED'
  | 'INVALID_INPUT'
  | 'SPAWN_FAILED'
  | 'SESSION_READ_FAILED'
  | 'SESSION_LOCKED';

export type CrawlActionResult<T> =
  { ok: true; value: T } | { ok: false; code: CrawlErrorCode; message: string };

function failure<T>(code: CrawlErrorCode, message: string): CrawlActionResult<T> {
  return { ok: false, code, message };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join('; ');
}

/** Same rule as the login script: a platform name is a directory name, not a path. */
const platformSchema = z
  .string()
  .trim()
  .min(1, '平台不能为空')
  .max(40, '平台名最多 40 个字符')
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, '平台名只能包含字母、数字、点、下划线和连字符');

const runIdSchema = z.number().int('runId 必须是整数').positive('runId 必须为正数');

/**
 * End the browser that still holds a platform profile.
 *
 * A scan or login window that outlives its run leaves `SingletonLock` behind,
 * and every later scan then skips that platform with only a log line. Measured:
 * three profiles were held by two-day-old Chrome processes, so 知乎 / 小红书 /
 * X contributed nothing to the radar while the UI looked healthy.
 */
export async function releaseProfileAction(
  platform: unknown,
): Promise<CrawlActionResult<{ pid: number }>> {
  const parsed = platformSchema.safeParse(platform);
  if (!parsed.success) return failure('VALIDATION_FAILED', formatIssues(parsed.error));

  const released = await releaseProfileLock(platformProfileDir(parsed.data));
  if (!released.ok) return failure('SESSION_LOCKED', released.reason);

  revalidatePath(CRAWL_PATH);
  return { ok: true, value: { pid: released.pid } };
}

/**
 * Start `pnpm crawl:login <platform>` detached and return immediately. The
 * browser window is the operator's; the request never waits for it, and this
 * process never reads the profile or its cookies.
 */
export async function startLoginAction(
  platform: unknown,
): Promise<CrawlActionResult<{ started: true; url: string | null; logPath: string }>> {
  const parsed = platformSchema.safeParse(platform);
  if (!parsed.success) return failure('VALIDATION_FAILED', formatIssues(parsed.error));

  // The script refuses to launch while another window owns the profile, and it
  // does so in a log file nobody reads. Say it here, where the button is.
  if (isProfileLocked(platformProfileDir(parsed.data))) {
    return failure(
      'SESSION_LOCKED',
      '该平台的登录窗口还开着：请先关闭旧窗口，再点「重新登录」。',
    );
  }

  const url = PLATFORM_LOGIN_URLS[parsed.data] ?? null;

  try {
    const args = ['crawl:login', parsed.data, ...(url === null ? [] : [url])];
    const child = spawn('pnpm', args, {
      cwd: process.cwd(),
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    // Without a listener an ENOENT from spawn would crash the server process.
    child.on('error', (error) => {
      console.error('登录进程启动失败:', error);
    });
    // The child owns its session: it must outlive this request and this worker.
    child.unref();
  } catch (error) {
    return failure('SPAWN_FAILED', `无法启动登录进程：${messageOf(error)}`);
  }

  return {
    ok: true,
    value: { started: true, url, logPath: `~/.demandx/logs/login-${parsed.data}.log` },
  };
}

/** Launch a short headless check of the profile's auth cookie names. */
export async function checkLoginAction(
  platform: unknown,
): Promise<CrawlActionResult<LoginCheck>> {
  const parsed = platformSchema.safeParse(platform);
  if (!parsed.success) return failure('VALIDATION_FAILED', formatIssues(parsed.error));

  const check = await detectLogin(platformProfileDir(parsed.data), parsed.data);
  return { ok: true, value: check };
}

/** Read-only: the page polls this while a login window is open. */
export async function getSessionStatusAction(
  platform: unknown,
): Promise<CrawlActionResult<SessionStatus>> {
  const parsed = platformSchema.safeParse(platform);
  if (!parsed.success) return failure('VALIDATION_FAILED', formatIssues(parsed.error));

  try {
    return { ok: true, value: await readSessionStatus(parsed.data) };
  } catch (error) {
    return failure('SESSION_READ_FAILED', `读取会话目录失败：${messageOf(error)}`);
  }
}

export async function getCrawlSettingsAction(): Promise<CrawlActionResult<CrawlSettings>> {
  const read = await getSetting(CRAWL_SETTINGS_KEY, crawlSettingsSchema);
  if (!read.ok) return failure(read.code, read.message);

  // No row yet is the defaults, not an error: the form must render with values
  // the operator can save as-is.
  return { ok: true, value: read.value ?? DEFAULT_CRAWL_SETTINGS };
}

export async function saveCrawlSettingsAction(
  raw: unknown,
): Promise<CrawlActionResult<CrawlSettings>> {
  const parsed = crawlSettingsSchema.safeParse(raw);
  if (!parsed.success) return failure('VALIDATION_FAILED', formatIssues(parsed.error));

  const saved = await setSetting(CRAWL_SETTINGS_KEY, parsed.data);
  if (!saved.ok) return failure(saved.code, saved.message);

  revalidatePath(CRAWL_PATH);
  return { ok: true, value: parsed.data };
}

/** Re-run S1 for a run whose pages needed a person. */
export async function retryRunAction(
  runId: unknown,
): Promise<CrawlActionResult<{ jobId: string | null }>> {
  const parsed = runIdSchema.safeParse(runId);
  if (!parsed.success) return failure('VALIDATION_FAILED', formatIssues(parsed.error));

  const queued = await enqueueS1(parsed.data);
  if (!queued.ok) return failure(queued.code, queued.message);

  revalidatePath(CRAWL_PATH);
  return { ok: true, value: { jobId: queued.value.jobId } };
}
