import { and, desc, gte, ilike, or, sql, type SQL } from 'drizzle-orm';

import { db } from '@/lib/db/client';
import { caseStudies } from '@/lib/db/schema/cases';
import { fail, ok, type Result } from '@/lib/quota/types';

/**
 * Retrieval over the case library.
 *
 * The library is precedent, not evidence: a case says "someone already built
 * this and charged X", which is the opposite of what a run's `evidence` rows
 * prove. Matching is deliberately literal (substring over the indexed text
 * columns) because a semantic index would let a loosely related case look like
 * a direct analogue — and a copied idea needs the *direct* analogue.
 */

export interface CaseSearchInput {
  /** Free words; every word must appear somewhere in title/summary/category/model. */
  q?: string;
  /** Minimum monthly revenue in USD. */
  minRevenue?: number;
  maxRevenue?: number;
  /** `starterstory` | `indiehackers` | `baremetrics` */
  source?: string;
  limit?: number;
}

export interface CaseHit {
  id: number;
  url: string;
  source: string;
  title: string;
  summary: string | null;
  category: string | null;
  businessModel: string | null;
  revenueMonth: number | null;
  revenueNote: string | null;
  founders: number | null;
  customers: number | null;
  foundedYear: number | null;
  /** Named growth channels; empty when the source does not state them. */
  channels: string[];
  /** Human line the chat can quote without re-reading the row. */
  headline: string;
}

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 25;

function toHit(row: {
  id: number;
  url: string;
  source: string;
  title: string;
  summary: string | null;
  category: string | null;
  businessModel: string | null;
  revenueMonth: string | null;
  revenueNote: string | null;
  founders: number | null;
  customers: number | null;
  foundedYear: number | null;
  channels: string[] | null;
}): CaseHit {
  const revenue = row.revenueMonth === null ? null : Number(row.revenueMonth);
  const headline = [
    row.title,
    row.category,
    row.businessModel,
    revenue === null ? null : `$${Math.round(revenue).toLocaleString('en-US')}/mo`,
    row.customers === null ? null : `${row.customers.toLocaleString('en-US')} customers`,
    row.channels !== null && row.channels.length > 0 ? `渠道 ${row.channels.slice(0, 4).join('/')}` : null,
  ]
    .filter((part): part is string => part !== null && part !== '')
    .join(' · ');

  return {
    id: row.id,
    url: row.url,
    source: row.source,
    title: row.title,
    summary: row.summary,
    category: row.category,
    businessModel: row.businessModel,
    revenueMonth: revenue,
    revenueNote: row.revenueNote,
    founders: row.founders,
    customers: row.customers,
    foundedYear: row.foundedYear,
    channels: row.channels ?? [],
    headline,
  };
}

/**
 * Newest-first by revenue, so "what worked" surfaces before a long tail of
 * unstated figures. Rows without revenue still match a keyword query: a founder
 * interview with no number is a better model for *how* than nothing at all.
 */
export async function searchCases(input: CaseSearchInput = {}): Promise<Result<CaseHit[]>> {
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const conditions: SQL[] = [];
  /** One SQL boolean per word, used both to filter and to rank. */
  const wordMatches: SQL[] = [];

  const words = (input.q ?? '')
    .split(/\s+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 2)
    .slice(0, 6);
  for (const word of words) {
    // Two matchers, because the two corpora differ:
    //   - English stems: a user types "invoice" and the case says "Invoicing",
    //     which a substring test misses entirely (`to_tsvector('english')`
    //     reduces both to `invoic`).
    //   - Chinese has no stemming in Postgres, and a two-character word is the
    //     whole signal, so the substring test is what makes「发票」find「发票工具」.
    const pattern = `%${word}%`;
    const stemmed = sql`to_tsvector('english', coalesce(${caseStudies.title}, '') || ' ' || coalesce(${caseStudies.summary}, '') || ' ' || coalesce(${caseStudies.category}, '') || ' ' || coalesce(${caseStudies.businessModel}, '')) @@ plainto_tsquery('english', ${word})`;
    const clause = or(
      stemmed,
      ilike(caseStudies.title, pattern),
      ilike(caseStudies.summary, pattern),
      ilike(caseStudies.category, pattern),
      ilike(caseStudies.businessModel, pattern),
    );
    if (clause !== undefined) wordMatches.push(clause);
  }

  // At least one word, then rank by how many matched. Requiring every word
  // turned a real question ("invoicing for freelance designers") into zero
  // results even though the library had two invoicing businesses: retrieval
  // should surface the closest precedent, not demand an exact phrase.
  const relevance =
    wordMatches.length === 0
      ? sql`0`
      : sql`(${sql.join(
          wordMatches.map((clause) => sql`case when ${clause} then 1 else 0 end`),
          sql` + `,
        )})`;
  /**
   * At least two words must hit when the query has two or more.
   *
   * One-word matching let 「invoice accounting」 return an email-template story,
   * because `accounting` stems to `account` and the page said "account
   * interface". A query with 3–6 words still only needs 2, so the question-
   * shaped queries the model sends keep working — but a two-word query is now
   * all-or-nothing, which is what a user means by it.
   */
  const threshold = Math.min(2, wordMatches.length);
  if (wordMatches.length > 0) {
    const anyMatch = or(...wordMatches);
    if (anyMatch !== undefined) conditions.push(anyMatch);
  }
  if (threshold >= 2) {
    conditions.push(sql`${relevance} >= ${threshold}`);
  }

  if (input.minRevenue !== undefined) {
    conditions.push(gte(caseStudies.revenueMonth, String(input.minRevenue)));
  }
  if (input.maxRevenue !== undefined) {
    conditions.push(sql`${caseStudies.revenueMonth} <= ${String(input.maxRevenue)}`);
  }
  if (input.source !== undefined) {
    conditions.push(sql`${caseStudies.source} = ${input.source}`);
  }

  try {
    const rows = await db
      .select({
        id: caseStudies.id,
        url: caseStudies.url,
        source: caseStudies.source,
        title: caseStudies.title,
        summary: caseStudies.summary,
        category: caseStudies.category,
        businessModel: caseStudies.businessModel,
        revenueMonth: caseStudies.revenueMonth,
        revenueNote: caseStudies.revenueNote,
        founders: caseStudies.founders,
        customers: caseStudies.customers,
        foundedYear: caseStudies.foundedYear,
        channels: caseStudies.channels,
      })
      .from(caseStudies)
      .where(conditions.length === 0 ? undefined : and(...conditions))
      .orderBy(
        ...(wordMatches.length === 0 ? [] : [desc(relevance)]),
        desc(sql`coalesce(${caseStudies.revenueMonth}, 0)`),
        desc(caseStudies.id),
      )
      .limit(limit);

    return ok(rows.map(toHit));
  } catch (error) {
    const state = (error as { code?: unknown } | null)?.code;
    const detail = typeof state === 'string' ? ` (SQLSTATE ${state})` : '';
    return fail('STORAGE_FAILED', `检索案例库失败${detail}`);
  }
}

/**
 * The loader only crawls English pages, so a Chinese keyword can never match.
 * Reported as a fact rather than as an empty result: 「没有先例」 and 「你用了中文」
 * are different answers and only one of them is actionable.
 */
export function isNonLatin(query: string): boolean {
  return /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(query);
}

/** Library size and coverage, for the empty-state copy and the chat note. */
export async function caseLibraryStats(): Promise<
  Result<{ total: number; withRevenue: number; bySource: Record<string, number> }>
> {
  try {
    const rows = await db
      .select({
        source: caseStudies.source,
        total: sql<number>`count(*)::int`,
        withRevenue: sql<number>`count(${caseStudies.revenueMonth})::int`,
      })
      .from(caseStudies)
      .groupBy(caseStudies.source);

    const bySource: Record<string, number> = {};
    let total = 0;
    let withRevenue = 0;
    for (const row of rows) {
      bySource[row.source] = row.total;
      total += row.total;
      withRevenue += row.withRevenue;
    }
    return ok({ total, withRevenue, bySource });
  } catch (error) {
    const state = (error as { code?: unknown } | null)?.code;
    const detail = typeof state === 'string' ? ` (SQLSTATE ${state})` : '';
    return fail('STORAGE_FAILED', `读取案例库统计失败${detail}`);
  }
}
