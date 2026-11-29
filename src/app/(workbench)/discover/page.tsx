import type { Metadata } from 'next';

import { OpportunityPage } from '@/features/discovery/opportunity-page';
import { loadLatestScan } from '@/lib/discovery/memory';

export const metadata: Metadata = { title: '灵感雷达 · DemandX' };
export const dynamic = 'force-dynamic';

/**
 * A page rather than a dialog: the scan needs room for provenance, timings and
 * several opportunities, and the route gives the operator a link to return to.
 *
 * The last round is read here so returning to `/discover` shows it. It used to
 * live only in React state, so a navigation dropped it and the page re-scanned
 * to recover — spending a model round on every revisit.
 */
export default async function DiscoverPage() {
  const latest = await loadLatestScan();
  const initialBatch =
    latest.ok && latest.value !== null
      ? {
          scanId: latest.value.scanId,
          result: latest.value.result,
          createdAt: latest.value.createdAt.toISOString(),
        }
      : undefined;

  return <OpportunityPage initialBatch={initialBatch} />;
}
