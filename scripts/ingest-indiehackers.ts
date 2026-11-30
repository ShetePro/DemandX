import '@/lib/db/load-env';

import { setTimeout as sleep } from 'node:timers/promises';

import { parseIndieHackersProduct } from '@/lib/cases/sources';
import { upsertCaseStudies, type CaseStudyInput } from '@/lib/cases/repository';
import { closeDb } from '@/lib/db/client';
import { writeSnapshot } from '@/lib/evidence/snapshot';

/**
 * Indie Hackers' Products DB.
 *
 * The site sits behind Cloudflare: a plain fetch of any page — including its
 * product sitemaps — returns 403, so this importer drives a real browser and
 * reads the rendered product card. That is also the only way to see the
 * self-reported revenue, which the page paints client-side.
 *
 * Scope is honest about the wall: anonymous `/products` renders 23–24 cards and
 * its "Load More" link only re-sorts the same board, while `?sorting=` and the
 * product sitemaps demand an account. Coverage therefore comes from walking the
 * board ids the page exposes; the run reports exactly how many it found.
 *
 * Usage:
 *   pnpm cases:indiehackers                 # default board sweep
 *   pnpm cases:indiehackers --boards 10     # more boards
 *   pnpm cases:indiehackers --dry
 */

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_BOARDS = 12;
const DEFAULT_DELAY_MS = 2_500;

interface Options {
  boards: number;
  delayMs: number;
  dry: boolean;
}

function readInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { boards: DEFAULT_BOARDS, delayMs: DEFAULT_DELAY_MS, dry: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--boards':
        options.boards = readInt(argv[++index], DEFAULT_BOARDS);
        break;
      case '--delay-ms':
        options.delayMs = readInt(argv[++index], DEFAULT_DELAY_MS);
        break;
      case '--dry':
        options.dry = true;
        break;
      default:
        throw new Error(`未知参数：${arg ?? ''}`);
    }
  }
  return options;
}

/** Product paths on the listing, deduped and stripped of the post anchor. */
function productPaths(html: string): string[] {
  const paths = [...html.matchAll(/href="(\/product\/[^"?#]+)/g)].map((match) => match[1] ?? '');
  return [...new Set(paths)];
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ userAgent: USER_AGENT });

  try {
    const found = new Set<string>();
    for (let board = 0; board < options.boards; board += 1) {
      const url =
        board === 0
          ? 'https://www.indiehackers.com/products'
          : `https://www.indiehackers.com/products?board=${board}`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(3_500);
      const before = found.size;
      for (const path of productPaths(await page.content())) {
        if (!found.has(path)) found.add(path);
      }
      console.log(`  board ${board}: +${found.size - before}（累计 ${found.size}）`);
      if (options.delayMs > 0) await sleep(options.delayMs);
    }

    const paths = [...found];
    if (paths.length === 0) {
      console.error('❌ 列表页没有解析到任何产品；站点结构可能又变了');
      return 1;
    }

    console.log(
      `📚 Indie Hackers：${paths.length} 个产品${options.dry ? '（dry run）' : ''}`,
    );

    const rows: CaseStudyInput[] = [];
    for (const [index, path] of paths.entries()) {
      const url = `https://www.indiehackers.com${path}`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(2_500);
      const text = await page.evaluate(() => document.body.innerText);
      const title = await page.title();
      const parsed = parseIndieHackersProduct({ url, text, pageTitle: title });
      const line = `[${index + 1}/${paths.length}] ${parsed.title.slice(0, 32)} · ${
        parsed.revenueNote ?? '无营收'
      }${parsed.revenueSource === null ? '' : ` · ${parsed.revenueSource}`}`;

      if (options.dry) {
        console.log(`  ${line}`);
        continue;
      }

      const snapshot = await writeSnapshot({ text, url });
      rows.push({
        url,
        source: 'indiehackers',
        slug: parsed.slug,
        title: parsed.title,
        sourceKind: 'business',
        revenueMonth: parsed.revenueMonth,
        revenueNote: parsed.revenueNote,
        // `SELF-REPORTED` is the site's own label; keep it in the note so a
        // reader knows the figure is the founder's claim, not an audited number.
        summary: [parsed.tagline, parsed.revenueSource].filter(Boolean).join(' · ') || null,
        foundedYear: parsed.foundedYear,
        founders: parsed.founders,
        customers: null,
        category: null,
        businessModel: parsed.businessModel,
        channels: [],
        snapshotHash: snapshot.hash,
        fetchedAt: new Date(),
      });
      console.log(`  ${line}`);
      if (options.delayMs > 0) await sleep(options.delayMs);
    }

    if (options.dry) return 0;

    const written = await upsertCaseStudies(rows);
    if (!written.ok) {
      console.error(`❌ 写库失败：${written.message}`);
      return 1;
    }
    console.log(
      `✅ 写入 ${written.value.written} 条，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
    return 0;
  } finally {
    await browser.close();
  }
}

main()
  .then(async (code) => {
    await closeDb();
    process.exit(code);
  })
  .catch(async (error: unknown) => {
    console.error(error);
    await closeDb();
    process.exit(1);
  });
