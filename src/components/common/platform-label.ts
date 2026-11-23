/**
 * Operator-facing platform names, shared by every view that shows a source's
 * platform. Without it the evidence table said `xiaohongshu` while the crawl
 * settings said 小红书 for the same page.
 *
 * Platforms that only exist in the search layer (reddit / hn / github / web)
 * keep their ids: they are product names, not translations.
 */
export const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  zhihu: '知乎',
  twitter: 'X / Twitter',
  appstore: 'App Store',
};

export function platformLabel(platform: string): string {
  return PLATFORM_LABELS[platform] ?? platform;
}
