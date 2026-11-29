import { describe, expect, it } from 'vitest';

import {
  hasBusinessSignal,
  isFirstHandSource,
  isBlockedSource,
  isCommunitySource,
  queryKeywords,
  quoteGrounded,
  relevanceScore,
  scoreSource,
  selectSources,
} from './sources';
import type { DiscoverySource } from './types';

function source(url: string, title: string, snippet: string): DiscoverySource {
  return { url, title, snippet, platform: 'web' };
}

function candidate(url: string, title: string, snippet: string, query: string) {
  return { source: source(url, title, snippet), query };
}

describe('isFirstHandSource', () => {
  it('accepts community threads and GitHub issues', () => {
    expect(isFirstHandSource('https://www.reddit.com/r/smallbusiness/comments/x')).toBe(true);
    expect(isFirstHandSource('https://news.ycombinator.com/item?id=1')).toBe(true);
    expect(isFirstHandSource('https://github.com/acme/app/issues/42')).toBe(true);
  });

  it('rejects vendor pages and repos', () => {
    expect(isFirstHandSource('https://invoice-generator.com/')).toBe(false);
    expect(isFirstHandSource('https://github.com/acme/app')).toBe(false);
    expect(isFirstHandSource('not a url')).toBe(false);
  });
});

describe('hasBusinessSignal', () => {
  it('matches money, hiring and paid alternatives in both languages', () => {
    for (const text of [
      '价格 200 元',
      '愿意付费',
      '外包太贵',
      'pricing page',
      'we hire a VA',
      'alternatives to X',
      // Traditional Chinese sources are common in the radar's Taiwan/HK hits.
      '這個工具收費 300 元',
      '每月付費訂閱',
      '報價單太麻煩',
    ]) {
      expect(hasBusinessSignal(text)).toBe(true);
    }
  });

  it('does not treat plain emotion as a market signal', () => {
    expect(hasBusinessSignal('好烦啊，每天都很累')).toBe(false);
  });
});

describe('queryKeywords', () => {
  it('keeps domain nouns and drops workflow filler', () => {
    expect(queryKeywords('发票 报销 手工 excel 小公司 财务')).toEqual(['发票', '报销']);
    expect(queryKeywords('invoice reconciliation spreadsheet small business software')).toEqual([
      'invoice',
      'reconciliation',
    ]);
  });

  it('ignores site: operators and platform names', () => {
    expect(queryKeywords('site:reddit.com invoice tool pay')).toEqual(['invoice']);
    expect(queryKeywords('知乎 发票 报销')).toEqual(['发票', '报销']);
  });
});

describe('relevanceScore / scoreSource', () => {
  it('ranks a relevant page above an unrelated one', () => {
    const relevant = source('https://example.com/a', '发票报销工具', '每月 29 元');
    const unrelated = source('https://example.com/b', '天龙八部', '鸠摩智');
    expect(relevanceScore(relevant, '发票 报销')).toBeGreaterThan(0);
    expect(relevanceScore(unrelated, '发票 报销')).toBe(0);
    expect(scoreSource(relevant, '发票 报销')).toBeGreaterThan(scoreSource(unrelated, '发票 报销'));
  });

  it('matches a CJK phrase through its bigrams, not just the exact word', () => {
    const paraphrase = source('https://example.com/x', '合同起草太麻烦', '外包报价每月 300 元');
    expect(relevanceScore(paraphrase, '律所 文书起草 外包')).toBeGreaterThan(0);
  });

  it('rewards community hosts and money words', () => {
    const plain = scoreSource(
      source('https://www.reddit.com/r/x', '门店排班', '太麻烦'),
      '排班 门店',
    );
    const paid = scoreSource(
      source('https://www.reddit.com/r/x', '门店排班', '愿意付费'),
      '排班 门店',
    );
    expect(paid).toBeGreaterThan(plain);
  });

  it('marks blocked hosts negative so they never reach a slot', () => {
    expect(scoreSource(source('https://blog.csdn.net/x', '发票报销', '价格'), '发票 报销')).toBe(
      -1,
    );
  });
});

describe('quoteGrounded', () => {
  it('accepts a verbatim quote and a close paraphrase', () => {
    const text = '我们每天手工对账，愿意付费买一个工具，预算每月 200 元。';
    expect(quoteGrounded('愿意付费买一个工具', text)).toBe(true);
    expect(quoteGrounded('每天手工对账 愿意付费', text)).toBe(true);
  });

  it('rejects an invented quote', () => {
    expect(quoteGrounded('这个市场至少有十亿规模', '我们每天手工对账，愿意付费。')).toBe(false);
    expect(quoteGrounded('ok', '我们每天手工对账')).toBe(false);
  });
});

describe('hosts', () => {
  it('blocks content farms and dictionaries', () => {
    expect(isBlockedSource('https://blog.csdn.net/x/article')).toBe(true);
    expect(isBlockedSource('https://dictionary.cambridge.org/x')).toBe(true);
    expect(isBlockedSource('https://www.toutiao.com/article/1')).toBe(true);
    expect(isBlockedSource('https://tw.ichacha.net/zaoju/solo.html')).toBe(true);
    expect(isBlockedSource('https://www.youtube.com/watch?v=1')).toBe(true);
  });

  it('recognises community hosts, including subdomains', () => {
    expect(isCommunitySource('https://old.reddit.com/r/saas')).toBe(true);
    expect(isCommunitySource('https://news.ycombinator.com/item?id=1')).toBe(true);
    expect(isCommunitySource('https://example.com/blog')).toBe(false);
  });
});

describe('selectSources', () => {
  it('stops one site from filling the pool', () => {
    // Measured round 81: 15 of 20 snippets were news.ycombinator.com comments
    // while 小红书/知乎 supplied 5, so a Chinese social-platform question was
    // answered from English dev threads.
    const topics = ['视频', '播客', 'letter', '文案', '课程', '选题', '剪辑', '排版'];
    const hn = Array.from({ length: 15 }, (_unused, index) => {
      const topic = topics[index % topics.length]!;
      return candidate(
        `https://news.ycombinator.com/item?id=${1000 + index}`,
        `内容创作 ${topic} workflow #${index}`,
        `愿意付费 for 内容创作 ${topic} tools, edition ${index}`,
        `内容创作 ${topic}`,
      );
    });
    const xhsNotes = [
      ['内容创作 排期', '每天想选题到凌晨，求推荐一个内容创作 排期工具，愿意付费'],
      ['内容创作 剪辑', '剪一条视频四个小时，有没有便宜的内容创作 流水线工具'],
      ['内容创作 数据', '小红书后台数据看不懂，想要内容创作 复盘看板，愿意付费'],
      ['内容创作 素材', '素材散在三个硬盘里，找一段配乐要半小时，内容创作 管理工具求推荐'],
      ['内容创作 分发', '一条内容要手动发五个平台，内容创作 分发工具太贵了'],
    ];
    const xhs = xhsNotes.map(([query, snippet], index) =>
      candidate(`https://www.xiaohongshu.com/explore/${index}`, query!, snippet!, query!),
    );

    const selected = selectSources([...hn, ...xhs], 20);

    const hosts = selected.map((item) => new URL(item.url).hostname);
    // Without the cap all 15 HN comments outranked 小红书; with it, HN stops at
    // the cap and every 小红书 page survives.
    expect(hosts.filter((host) => host === 'news.ycombinator.com').length).toBeLessThanOrEqual(6);
    expect(hosts.filter((host) => host === 'www.xiaohongshu.com')).toHaveLength(5);
  });

  it('drops blocked pages and duplicate URLs, keeping the best first', () => {
    const query = '发票 报销';
    const candidates = [
      candidate('https://blog.csdn.net/x', '发票报销', '每月 29 元', query),
      candidate('https://www.reddit.com/r/a', '发票报销太麻烦', '愿意付费', query),
      candidate('https://example.com/price', '发票报销工具', '每月 29 美元', query),
      candidate('https://example.com/price', '发票报销工具', '每月 29 美元', '发票 报销'),
    ];

    const selected = selectSources(candidates, 10);

    expect(selected[0]?.url).toBe('https://www.reddit.com/r/a');
    expect(selected.some((item) => item.url.includes('csdn'))).toBe(false);
    expect(selected.filter((item) => item.url === 'https://example.com/price')).toHaveLength(1);
  });

  it('drops a software download portal that merely repeats the keyword', () => {
    // Measured on a broad「软件开发」round: 腾讯软件中心 / PC下载网 filled four of
    // twelve source slots while describing no workflow at all.
    const query = '软件开发';
    const selected = selectSources(
      [
        candidate('https://example.com/dl', '软件下载大全 - 绿色免费软件', '软件开发 下载站', query),
        candidate(
          'https://news.ycombinator.com/item?id=1',
          '独立开发三年，我的软件卖了 4000 份',
          '软件开发 太难了，我自己做了个工具，愿意付费的用户比想象中多。',
          query,
        ),
      ],
      10,
    );

    expect(selected.map((item) => item.url)).toEqual(['https://news.ycombinator.com/item?id=1']);
  });

  it('drops an off-topic page that carries no commercial signal', () => {
    const selected = selectSources(
      [
        candidate(
          'https://www.zhihu.com/question/1',
          '国外有哪些著名的求职网站？',
          'Glassdoor 收录了很多职位',
          '律所 文书 外包 替代方案',
        ),
        candidate(
          'https://example.com/invoice',
          '律所文书外包报价',
          '愿意付费买模板，每月 200 元',
          '律所 文书 外包 替代方案',
        ),
      ],
      10,
    );

    expect(selected.map((item) => item.url)).toEqual(['https://example.com/invoice']);
  });

  it('drops a zero-match page even when it talks about money', () => {
    const selected = selectSources(
      [
        candidate(
          'https://coinmarketcap.com/currencies/bitcoin/',
          'Bitcoin price today',
          'The live Bitcoin price is $76,577.68 USD',
          '工厂 质检 流程',
        ),
      ],
      10,
    );

    expect(selected).toHaveLength(0);
  });

  it('caps how many sources one query may contribute', () => {
    const query = '发票 报销';
    const candidates = Array.from({ length: 8 }, (_, index) =>
      candidate(`https://example.com/${index}`, `发票报销 ${index}`, `价格 ${index} 元`, query),
    );

    expect(selectSources(candidates, 30, 3)).toHaveLength(3);
  });

  it('honours the total cap', () => {
    const query = '发票 报销';
    const candidates = Array.from({ length: 10 }, (_, index) =>
      candidate(`https://example.com/${index}`, `发票报销 ${index}`, `价格 ${index} 元`, query),
    );

    expect(selectSources(candidates, 4, 10)).toHaveLength(4);
  });
});
