import '@/lib/db/load-env';

import { setTimeout as sleep } from 'node:timers/promises';

import { parseBaremetricsFeed } from '@/lib/cases/sources';
import { upsertCaseStudies, type CaseStudyInput } from '@/lib/cases/repository';
import { closeDb } from '@/lib/db/client';
import { writeSnapshot } from '@/lib/evidence/snapshot';

/**
 * Baremetrics Open Startups: founders who publish their MRR feed through
 * Baremetrics' own public endpoint. Small, but the numbers are machine-readable
 * and the founder chose to publish them, which is a better evidence grade than
 * a page our reader had to interpret.
 *
 * Usage:
 *   pnpm cases:baremetrics            # fetch the feed and write it
 *   pnpm cases:baremetrics --dry      # report only, no writes
 */

const FEED_URL = 'https://app.baremetrics.com/api/public_data.json';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function main(): Promise<number> {
  const dry = process.argv.includes('--dry');
  const started = Date.now();

  const response = await fetch(FEED_URL, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    console.error(`❌ Baremetrics 公共数据接口返回 ${response.status}`);
    return 1;
  }

  const parsed = parseBaremetricsFeed(await response.json());
  console.log(`📊 Baremetrics open startups：${parsed.length} 家可入库（${dry ? 'dry run' : '写库'}）`);

  if (dry) {
    for (const row of parsed) {
      console.log(`  · ${row.title.padEnd(22)} ${row.revenueNote}`);
    }
    return 0;
  }

  const rows: CaseStudyInput[] = [];
  for (const company of parsed) {
    // The profile page is the source a reader can open; it redirects to the
    // company's own dashboard URL, which is what the feed publishes.
    const url = `https://baremetrics.com/open-startups#${company.slug}`;
    const snapshot = await writeSnapshot({
      text: [
        company.title,
        company.revenueNote,
        company.summary,
        `源：Baremetrics Open Startups（${FEED_URL}）`,
      ].join('\n'),
      url,
    });
    rows.push({
      url,
      source: 'baremetrics',
      slug: company.slug,
      title: company.title,
      sourceKind: 'story',
      revenueMonth: company.revenueMonth,
      revenueNote: company.revenueNote,
      summary: company.summary,
      foundedYear: null,
      founders: null,
      customers: company.customers,
      category: null,
      businessModel: company.businessModel,
      channels: [],
      snapshotHash: snapshot.hash,
      fetchedAt: new Date(),
    });
  }

  const written = await upsertCaseStudies(rows);
  if (!written.ok) {
    console.error(`❌ 写库失败：${written.message}`);
    return 1;
  }

  console.log(
    `✅ 写入 ${written.value.written} 条，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
  await sleep(0);
  return 0;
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
