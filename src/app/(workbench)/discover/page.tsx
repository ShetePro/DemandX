import type { Metadata } from 'next';

import { OpportunityPage } from '@/features/discovery/opportunity-page';

export const metadata: Metadata = { title: '灵感雷达 · DemandX' };
export const dynamic = 'force-dynamic';

/**
 * A page rather than a dialog: the scan needs room for provenance, timings and
 * several opportunities, and the route gives the operator a link to return to.
 *
 * The page owns its rounds in a per-document store (`opportunity-page.tsx`), so
 * a client-side navigation back keeps them while a refresh clears them. Nothing
 * is read from the database here: the stored rows are the radar's *memory* for
 * planning, not the list to render.
 */
export default function DiscoverPage() {
  return <OpportunityPage />;
}
