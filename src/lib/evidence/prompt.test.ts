import { describe, expect, it } from 'vitest';

import { EXCERPT_BUDGET } from './excerpt';
import { buildExtractionPrompt } from './prompt';

const URL = 'https://www.v2ex.com/t/123456';

describe('buildExtractionPrompt', () => {
  it('budgets a long body instead of sending the whole page', () => {
    const chrome = Array.from({ length: 600 }, (_, i) => `导航区域 ${i} · 版权说明`);
    const signal = '我每天手动同步三个平台的库存，太麻烦了。';
    const text = `${chrome.join('\n')}\n${signal}\n${chrome.join('\n')}`;

    const { user } = buildExtractionPrompt({ url: URL, platform: 'v2ex', text });

    expect(user).toContain(signal);
    // The excerpt plus the wrapper line ("平台/地址/正文/引号") stays in budget.
    expect(user.length).toBeLessThan(EXCERPT_BUDGET + 200);
  });

  it('keeps short bodies intact', () => {
    const { user } = buildExtractionPrompt({
      url: URL,
      platform: 'v2ex',
      text: '三个平台改库存改到凌晨两点。',
    });

    expect(user).toContain('三个平台改库存改到凌晨两点。');
  });

  it('forbids rewriting in the system prompt', () => {
    const { system } = buildExtractionPrompt({ url: URL, platform: 'v2ex', text: '正文' });

    expect(system).toContain('不得改写');
    expect(system).toContain('不得翻译');
    expect(system).toContain('只摘录原文');
    expect(system).toContain('{"items": []}');
    expect(system).toContain('最多 3 条');
    expect(system).toContain('各不超过 120 字');
  });

  it('carries the platform and url into the user message', () => {
    const { user } = buildExtractionPrompt({
      url: URL,
      platform: 'reddit',
      text: 'I sync stock across three shops every night.',
    });

    expect(user).toContain('reddit');
    expect(user).toContain(URL);
  });
});
