/**
 * Deterministic readers for the two libraries that are not Starter Story.
 *
 * Both are deliberately narrow: they read what the source *states*, never what
 * it implies. Baremetrics publishes a machine-readable feed (company, MRR,
 * customers, currency); Indie Hackers renders a product card with a self-
 * reported monthly revenue and a founder/business-model block. Anything that
 * needs judgement — category, wedge, why it worked — is left to the LLM pass so
 * a bad guess cannot enter the library as a fact.
 */

/** One `app.baremetrics.com/api/public_data.json` entry. */
export interface BaremetricsCompany {
  id: number;
  company: string;
  url: string;
  mrr: number;
  customers: number;
  /** `$`, `€`, `£`, `CHF`… */
  currency: string;
}

export interface ParsedBaremetricsCase {
  slug: string;
  title: string;
  revenueMonth: number;
  revenueNote: string;
  customers: number;
  summary: string;
  businessModel: string;
}

/**
 * Approximate USD rates for the currencies this feed actually uses. The feed
 * reports in the founder's own currency, so a comparison column needs a rate;
 * the original amount and currency stay in `revenueNote` so a reader can always
 * see what was converted.
 */
const USD_RATES: Readonly<Record<string, number>> = {
  $: 1,
  USD: 1,
  '€': 1.08,
  EUR: 1.08,
  '£': 1.27,
  GBP: 1.27,
  CHF: 1.12,
};

export function baremetricsToUsd(mrr: number, currency: string): number | null {
  const rate = USD_RATES[currency.trim().toUpperCase()] ?? USD_RATES[currency.trim()];
  if (rate === undefined) return null;
  return Math.round(mrr * rate * 100) / 100;
}

/**
 * One company from the feed. `mrr` is already monthly, so there is no period
 * arithmetic to get wrong; the only judgement is the currency conversion, and
 * an unknown currency yields `null` rather than a silently wrong number.
 */
export function parseBaremetricsCompany(
  key: string,
  company: BaremetricsCompany,
): ParsedBaremetricsCase | null {
  const usd = baremetricsToUsd(company.mrr, company.currency);
  if (usd === null) return null;
  const currency = company.currency === '$' ? 'USD' : company.currency;
  return {
    slug: key,
    title: company.company.trim(),
    revenueMonth: usd,
    revenueNote: `${company.currency}${company.mrr.toLocaleString('en-US')}/mo · customers ${company.customers.toLocaleString('en-US')}`,
    customers: company.customers,
    summary: `MRR ${currency}${company.mrr.toLocaleString('en-US')} with ${company.customers.toLocaleString('en-US')} paying customers, published by the founder through Baremetrics Open Startups.`,
    // The feed only lists companies that charge for a product; no plan detail.
    businessModel: 'Subscription',
  };
}

/** The listing payload as JSON, with malformed entries dropped rather than guessed. */
export function parseBaremetricsFeed(raw: unknown): ParsedBaremetricsCase[] {
  if (raw === null || typeof raw !== 'object') return [];
  const out: ParsedBaremetricsCase[] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue;
    const row = value as Record<string, unknown>;
    if (
      typeof row['company'] !== 'string' ||
      typeof row['url'] !== 'string' ||
      typeof row['mrr'] !== 'number' ||
      typeof row['customers'] !== 'number' ||
      typeof row['currency'] !== 'string'
    ) {
      continue;
    }
    const parsed = parseBaremetricsCompany(key, {
      id: typeof row['id'] === 'number' ? row['id'] : 0,
      company: row['company'],
      url: row['url'],
      mrr: row['mrr'],
      customers: row['customers'],
      currency: row['currency'],
    });
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

/** The product card Indie Hackers renders above the fold. */
export interface ParsedIndieHackersProduct {
  slug: string;
  title: string;
  tagline: string | null;
  revenueMonth: number | null;
  revenueNote: string | null;
  businessModel: string | null;
  founders: number | null;
  foundedYear: number | null;
  /** `SELF-REPORTED` / `VERIFIED` badge, kept because it changes the grade. */
  revenueSource: string | null;
}

const MONTHLY_REVENUE = /\$\s?([0-9][0-9,]*(?:\.[0-9]+)?)\s*([KMB])?\s*\/\s*(mo|month)\b/i;

/**
 * A product page's text, as the browser render gives it:
 *
 *   ConvertKit | Email Marketing for Bloggers | $1.4m/mo | SELF-REPORTED |
 *   JULY 2019 | Product type Software | ... | Business model Subscription |
 *   Founders 1 | Started Jan 2013
 */
export function parseIndieHackersProduct(input: {
  url: string;
  text: string;
  /** `document.title`, which the page sets even when the card is sparse. */
  pageTitle?: string | null;
}): ParsedIndieHackersProduct {
  const text = input.text.replace(/\s+/g, ' ').trim();
  // The card is pipe-delimited ("Business model | Subscription | Founders | 1"),
  // so field regexes read a flattened copy while the title/tagline split keeps
  // the separators.
  const flat = text.replace(/\s*\|\s*/g, ' ');
  const pathname = (() => {
    try {
      return new URL(input.url).pathname;
    } catch {
      return input.url;
    }
  })();
  const slug = pathname.split('/').filter(Boolean).at(-1) ?? '';

  // The card is `Name | tagline | revenue | badge`: take the segment before the
  // revenue figure as the tagline, and never fall back to the page's <title>,
  // which appends "- Indie Hackers".
  const segments = text.split('|').map((part) => part.trim());
  const revenueIndex = segments.findIndex((part) => MONTHLY_REVENUE.test(part));
  // The card reads `Name | tagline | revenue`, preceded by the site navigation,
  // so the two segments before the figure are the product's own words.
  const cardTitle = revenueIndex >= 2 ? segments[revenueIndex - 2] : undefined;
  const cardTagline = revenueIndex >= 1 ? segments[revenueIndex - 1] : undefined;
  const titleFromPage = input.pageTitle?.replace(/\s*[-–|]\s*Indie Hackers.*$/i, '').trim();
  const title = cardTitle?.trim() || titleFromPage || slug;

  const revenue = MONTHLY_REVENUE.exec(text);
  const multiplier: Record<string, number> = { '': 1, K: 1_000, M: 1_000_000, B: 1_000_000_000 };
  const revenueMonth =
    revenue?.[1] === undefined
      ? null
      : Math.round(
          Number.parseFloat(revenue[1].replace(/,/g, '')) *
            (multiplier[revenue[2]?.toUpperCase() ?? ''] ?? 1) *
            100,
        ) / 100;

  const badge = /\b(SELF-REPORTED|VERIFIED)\b/i.exec(text);
  // `Business model X` runs to the next known label, or to the end of the
  // card when the product is the last thing the page prints.
  const model = /\bBusiness model\s+(.+?)(?=\s+(?:Founders|Started|Platforms|Product type)\b|$)/i.exec(flat);
  const founders = /\bFounders\s+(\d{1,5})\b/i.exec(flat);
  const started = /\bStarted\s+([A-Z][a-z]{2,8})\s+(\d{4})\b/.exec(flat);

  return {
    slug,
    title,
    tagline: cardTagline === undefined || cardTagline === cardTitle ? null : cardTagline,
    revenueMonth,
    revenueNote: revenue?.[0] === undefined ? null : revenue[0].replace(/\s+/g, ''),
    businessModel: model?.[1] === undefined ? null : model[1].trim(),
    founders: founders?.[1] === undefined ? null : Number.parseInt(founders[1], 10),
    foundedYear: started?.[2] === undefined ? null : Number.parseInt(started[2], 10),
    revenueSource: badge?.[1]?.toUpperCase() ?? null,
  };
}
