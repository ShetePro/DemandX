import { describe, expect, it } from 'vitest';

import {
  baremetricsToUsd,
  parseBaremetricsFeed,
  parseIndieHackersProduct,
} from './sources';

describe('baremetricsToUsd', () => {
  it('converts the currencies the feed actually publishes', () => {
    expect(baremetricsToUsd(1000, '$')).toBe(1000);
    expect(baremetricsToUsd(1000, '£')).toBe(1270);
    expect(baremetricsToUsd(1000, 'CHF')).toBe(1120);
  });

  it('returns null for a currency it has no rate for', () => {
    // A guessed rate would put a wrong number in a comparison column.
    expect(baremetricsToUsd(1000, 'XYZ')).toBeNull();
  });
});

describe('parseBaremetricsFeed', () => {
  it('reads company, MRR, customers and keeps the original wording', () => {
    const parsed = parseBaremetricsFeed({
      super: {
        id: 1,
        company: 'Super',
        url: 'https://super.baremetrics.com',
        mrr: 76931,
        customers: 4075,
        currency: '$',
      },
    });

    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      slug: 'super',
      title: 'Super',
      revenueMonth: 76931,
      customers: 4075,
      businessModel: 'Subscription',
    });
    expect(parsed[0]?.revenueNote).toContain('$76,931/mo');
    expect(parsed[0]?.revenueNote).toContain('4,075');
  });

  it('drops malformed rows instead of inventing fields', () => {
    const parsed = parseBaremetricsFeed({
      broken: { company: 'No MRR', url: 'https://x.baremetrics.com' },
      unknownCurrency: {
        id: 2,
        company: 'Foreign',
        url: 'https://f.baremetrics.com',
        mrr: 100,
        customers: 1,
        currency: '代币',
      },
      ok: {
        id: 3,
        company: 'Fine',
        url: 'https://ok.baremetrics.com',
        mrr: 10,
        customers: 2,
        currency: '$',
      },
    });

    expect(parsed.map((row) => row.slug)).toEqual(['ok']);
  });

  it('survives a non-object payload', () => {
    expect(parseBaremetricsFeed(null)).toEqual([]);
    expect(parseBaremetricsFeed('nope')).toEqual([]);
  });
});

describe('parseIndieHackersProduct', () => {
  const TEXT = [
    'Starting Up | Case Studies | Ideas DB | Products DB | Sign in | Join',
    'Products DB | SHARE | COPIED | RETRY | VISIT WEBSITE',
    'ConvertKit | Email Marketing for Bloggers | $1.4m/mo | SELF-REPORTED | JULY 2019',
    'Product type | Software | What it does | Email, SMS, & messaging campaigns',
    'Business model | Subscription | Founders | 1 | Started | Jan 2013',
  ].join(' | ');

  it('reads the card the page renders above the fold', () => {
    const parsed = parseIndieHackersProduct({
      url: 'https://www.indiehackers.com/product/convertkit',
      text: TEXT,
    });

    expect(parsed).toMatchObject({
      slug: 'convertkit',
      title: 'ConvertKit',
      tagline: 'Email Marketing for Bloggers',
      revenueMonth: 1_400_000,
      revenueNote: '$1.4m/mo',
      businessModel: 'Subscription',
      founders: 1,
      foundedYear: 2013,
      revenueSource: 'SELF-REPORTED',
    });
  });

  it('keeps revenue null when the product states none', () => {
    const parsed = parseIndieHackersProduct({
      url: 'https://www.indiehackers.com/product/side-project',
      text: 'Side Project | A tiny tool | Product type | Software | Business model | One-time',
      pageTitle: 'Side Project - Indie Hackers',
    });

    expect(parsed.revenueMonth).toBeNull();
    expect(parsed.revenueNote).toBeNull();
    expect(parsed.title).toBe('Side Project');
    expect(parsed.businessModel).toBe('One-time');
  });
});
