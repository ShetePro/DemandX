import { detectChallenge } from './challenge';
import { isTimeoutError } from './error';
import { extractReadable } from './extract';
import { waitForHumanClearance } from './human-wait';
import { platformForUrl } from './platform-profile';
import type { CrawlCallOptions, CrawlPort, CrawlResult, HumanReason } from './port';
import { applyStealth, domDigest, humanizeSocialPage } from './stealth';

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * An unsettled page must still look like prose to count as a read.
 *
 * A client-rendered social page that never hydrated hands back its shell: nav
 * labels, footer, ICP filing number. Measured on this machine, douyin returns
 * 105–366 characters of exactly that. Returning it as `ok` made the run store an
 * empty snapshot and move on, so the operator watched the browser jump between
 * platforms without collecting anything.
 *
 * The test is "one sentence", not a character count: a real short article is
 * allowed through, while the shell — a list of UI labels with no sentence
 * punctuation — is not. Only unsettled pages are judged, because a page that
 * hydrated has already proved it rendered.
 */
const SHORT_PAGE_TEXT = 400;
const SENTENCE_END = /[。！？!?]/;
/** Hydration budget: a CSR app that misses it is still read, just un-settled. */
const DEFAULT_SETTLE_TIMEOUT_MS = 8_000;
/** Structure every article-shaped page has once its content has rendered. */
const DEFAULT_WAIT_FOR_SELECTOR = 'main, article, [role="main"]';

/**
 * How long a headed window stays open for the operator to clear a challenge.
 *
 * The window *is* the notification: a person sees a slider or a login form and
 * can finish it in place. The default is two minutes — long enough to notice
 * the window, short enough that a run does not sit idle; `0` disables waiting
 * and restores the old "report and move on" behaviour.
 */
export function defaultChallengeWaitMs(): number {
  const raw = process.env.CRAWL_CHALLENGE_WAIT_MS?.trim();
  if (raw === undefined || raw === '') return 120_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 120_000;
}

/**
 * The slice of Playwright's API the crawler needs. Keeping it structural lets
 * tests inject a fake launcher — no browser is started in the unit suite.
 */
export interface BrowserPage {
  goto(
    url: string,
    options: { waitUntil: 'domcontentloaded'; timeout: number },
  ): Promise<{ status(): number } | null>;
  waitForSelector(selector: string, options: { timeout: number }): Promise<unknown>;
  content(): Promise<string>;
  close(): Promise<void>;
  /** Optional so the unit fakes stay tiny; the real page always has it. */
  evaluate?: <T>(fn: () => T) => Promise<T>;
  /** Current URL; absent in fakes, which fall back to the requested URL. */
  url?: () => string;
  mouse?: { move(x: number, y: number, options?: { steps?: number }): Promise<void> };
}

export interface BrowserContext {
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
  addInitScript?: (script: string) => Promise<unknown>;
}

export type LaunchPersistent = (
  profileDir: string,
  options: { headless: boolean },
) => Promise<BrowserContext>;

/** A crawl port that also owns a browser context. */
export interface PlaywrightCrawler extends CrawlPort {
  dispose(): Promise<void>;
}

export interface PlaywrightCrawlerOptions {
  /**
   * Holds the platform session cookies; created by the manual login script.
   * A resolver lets one crawler serve several logged-in platforms: each
   * distinct directory is launched once and reused.
   */
  profileDir: string | ((url: string) => string);
  /** `false` by default: a human may need to log in or solve a challenge. */
  headless?: boolean;
  /** Injected in tests; production launches Chromium via `@playwright/test`. */
  launch?: LaunchPersistent;
  timeoutMs?: number;
  /**
   * Element that marks the page as hydrated. Waiting for it is what stops a
   * client-rendered app from being classified `NOT_HTML` while its shell is all
   * that exists.
   */
  waitForSelector?: string;
  /** How long to wait for that element; a miss is recorded, not fatal. */
  settleTimeoutMs?: number;
  /**
   * Time a headed window stays open for a person to finish a captcha or log in.
   * Only the browser tier, only headed; `0` never waits.
   */
  challengeWaitMs?: number;
  /** How often that window is re-read while waiting. Injected in tests. */
  challengePollMs?: number;
  /**
   * Called before that wait starts, so the caller can write an event the user
   * sees. The crawler itself has no channel to a run.
   */
  onChallenge?: (info: { url: string; platform: string | null; reason: HumanReason }) => void;
}

/** Flags a normal Chrome window has; automation-only flags stay off. */
const LAUNCH_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--no-first-run',
  '--no-default-browser-check',
];

const LAUNCH_OPTIONS = {
  args: LAUNCH_ARGS,
  /** Same reason as the social port: a hung launch must not eat the run. */
  timeout: 45_000,
  // `null` keeps the real window size in headed mode; a fixed viewport is one
  // of the cheapest automation signals.
  viewport: null,
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
} as const;

async function launchChromium(
  profileDir: string,
  options: { headless: boolean },
): Promise<BrowserContext> {
  // Must stay dynamic: `@playwright/test` is the only Playwright entry this
  // project installs (it re-exports the driver and shares the downloaded
  // browsers) and it is a devDependency. A static import would make a
  // production install without devDependencies fail at module load, taking the
  // static tier down with it; here the failure is confined to the browser tier.
  const { chromium } = await import('@playwright/test');
  const channel = process.env.CRAWL_BROWSER_CHANNEL?.trim() || 'chrome';

  // Prefer the operator's real Chrome: its TLS/HTTP fingerprint and fonts are
  // what a normal browser on this machine looks like.
  if (channel !== 'bundled') {
    try {
      const context = await chromium.launchPersistentContext(profileDir, {
        ...LAUNCH_OPTIONS,
        headless: options.headless,
        channel: channel as 'chrome',
      });
      await applyStealth(context);
      return context;
    } catch {
      // Chrome is not installed at that channel; fall back to the bundle.
    }
  }

  const context = await chromium.launchPersistentContext(profileDir, {
    ...LAUNCH_OPTIONS,
    headless: options.headless,
  });
  await applyStealth(context);
  return context;
}

/**
 * Tier 2: persistent browser profiles, so a login performed once by a human
 * keeps working for later crawls. One context per profile directory is reused
 * for the crawler's lifetime. Challenges are never solved by code: a headed
 * window is left open for the operator, and the crawl resumes once the wall is
 * gone (see `waitForHumanClearance`).
 */
export function createPlaywrightCrawler(options: PlaywrightCrawlerOptions): PlaywrightCrawler {
  const launch = options.launch ?? launchChromium;
  const headless = options.headless ?? false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const waitForSelector = options.waitForSelector ?? DEFAULT_WAIT_FOR_SELECTOR;
  const settleTimeoutMs = options.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
  const challengeWaitMs = options.challengeWaitMs ?? defaultChallengeWaitMs();
  const challengePollMs = options.challengePollMs ?? 2_000;
  const fixedProfile = options.profileDir;
  const profileFor = typeof fixedProfile === 'string' ? () => fixedProfile : fixedProfile;

  /**
   * One launch per (profile, headless) pair, shared by every URL that resolves
   * to it. Social profiles are forced headed: a headless session on a
   * logged-in account is the fastest route to a ban.
   */
  const contexts = new Map<string, Promise<BrowserContext>>();

  function contextFor(profileDir: string, sessionHeadless: boolean): Promise<BrowserContext> {
    const key = `${profileDir}|${sessionHeadless}`;
    const cached = contexts.get(key);
    if (cached !== undefined) return cached;

    // A rejected launch must not poison later crawls for this profile.
    const created = launch(profileDir, { headless: sessionHeadless }).catch((error: unknown) => {
      contexts.delete(key);
      throw error;
    });
    contexts.set(key, created);
    return created;
  }

  return {
    async crawl(url: string, call: CrawlCallOptions = {}): Promise<CrawlResult> {
      let page: BrowserPage | null = null;
      try {
        const social = platformForUrl(url) !== null;
        // Logged-in platforms: a real headed window, never the configured
        // headless mode; a headless session on the same profile is a ban signal.
        const sessionHeadless = social ? false : headless;
        page = await (await contextFor(profileFor(url), sessionHeadless)).newPage();
        const response = await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: timeoutMs,
        });

        // Best effort: a page that never renders the marker is still read, and
        // `settled: false` tells the caller the snapshot may be incomplete.
        let settled = true;
        try {
          await page.waitForSelector(waitForSelector, { timeout: settleTimeoutMs });
        } catch {
          settled = false;
        }

        // Logged-in social pages: a few seconds of human-like scrolling and
        // pointer movement before reading, then take the rendered post text.
        // Failures here are cosmetic; the page is still read.
        let rendered = '';
        if (social) {
          try {
            await humanizeSocialPage(page);
            rendered = await domDigest(page);
          } catch {
            rendered = '';
          }
        }

        let html = await page.content();

        // A 403 from Cloudflare is still a challenge page, so classify the body
        // before the status code.
        let challenge = detectChallenge(html, url);
        /** A cleared challenge leaves its 403 behind; the body is what matters. */
        let clearedByHuman = false;
        if (challenge !== null) {
          // A headed window is already in front of the operator: leave it open
          // and let them finish the captcha (or log in) instead of closing it
          // and reporting a dead end. Only code-free waiting happens here — the
          // page is never clicked, filled or solved by the crawler.
          const waitBudget = call.humanWaitMs ?? challengeWaitMs;
          const canWait = !sessionHeadless && waitBudget > 0 && challenge !== 'blocked';
          if (!canWait) return { status: 'needs_human', reason: challenge, url };

          options.onChallenge?.({ url, platform: platformForUrl(url), reason: challenge });
          const cleared = await waitForHumanClearance(challenge, {
            snapshot: () => page!.content(),
            currentUrl: () => page!.url?.() ?? url,
            timeoutMs: waitBudget,
            intervalMs: challengePollMs,
          });
          if (cleared.reason !== null) return { status: 'needs_human', reason: cleared.reason, url };

          // The wall is gone, but the page that replaced it may still be
          // hydrating; give it a short settle window before reading.
          try {
            await page.waitForSelector(waitForSelector, {
              timeout: Math.min(settleTimeoutMs, 3_000),
            });
            settled = true;
          } catch {
            settled = false;
          }
          if (social) {
            try {
              await humanizeSocialPage(page);
              rendered = await domDigest(page);
            } catch {
              // Cosmetic: the readable extraction is still attempted.
            }
          }
          html = await page.content();
          challenge = detectChallenge(html, url);
          if (challenge !== null) return { status: 'needs_human', reason: challenge, url };
          clearedByHuman = true;
        }

        if (!clearedByHuman && response !== null && response.status() >= 400) {
          return { status: 'error', code: 'HTTP_ERROR', url };
        }

        const article = extractReadable(html, url);
        if (article === null) return { status: 'error', code: 'NOT_HTML', url };

        // A page that never hydrated and yields only chrome is not a read. Report
        // it as a timeout so the caller can skip or retry, instead of storing a
        // snapshot that makes an empty round look successful.
        const readable = article.text.trim();
        if (!settled && readable.length < SHORT_PAGE_TEXT && !SENTENCE_END.test(readable)) {
          return { status: 'error', code: 'TIMEOUT', url };
        }

        // A CSR timeline is invisible to jsdom; append the live DOM text when
        // the readable extraction did not already contain it.
        const text =
          rendered !== '' && !article.text.includes(rendered.slice(0, 80))
            ? `${article.text}\n\n${rendered}`
            : article.text;

        return {
          status: 'ok',
          snapshot: { url, html, text, title: article.title },
          settled,
        };
      } catch (error) {
        return { status: 'error', code: isTimeoutError(error) ? 'TIMEOUT' : 'HTTP_ERROR', url };
      } finally {
        if (page !== null) await page.close().catch(() => undefined);
      }
    },

    /** Close every launched profile so the next `crawl` (or process) starts clean. */
    async dispose(): Promise<void> {
      const pending = [...contexts.values()];
      contexts.clear();

      await Promise.all(
        pending.map(async (contextPromise) => {
          try {
            await (await contextPromise).close();
          } catch {
            // Already closed, or the launch itself failed: disposal is best effort.
          }
        }),
      );
    },
  };
}
