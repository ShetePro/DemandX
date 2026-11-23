/** Why a page was skipped or queued for a person, in the operator's words. */
export const SOURCE_REASON_LABEL: Readonly<Record<string, string>> = {
  login: '需要登录',
  captcha: '验证码',
  blocked: '被拦截',
  robots: 'robots 限制',
  invalid_url: '链接无效',
  near_duplicate: '近似重复',
  CRAWL_ERROR: '抓取异常',
  LLM_UNAVAILABLE: '模型不可用',
  SNAPSHOT_MISSING: '快照缺失',
  off_topic: '与查询无关',
  blocked_host: '站点在黑名单',
  SNAPSHOT_FAILED: '快照写入失败',
  HTTP_ERROR: 'HTTP 错误',
  TIMEOUT: '请求超时',
  NOT_HTML: '不是网页',
  TOO_LARGE: '页面过大',
};

export function sourceReasonLabel(reason: string | null): string {
  if (reason === null) return '未知原因';
  return SOURCE_REASON_LABEL[reason] ?? reason;
}

export const SOURCE_EVENT_TYPE_LABEL: Readonly<Record<string, string>> = {
  'source.awaiting_human': '等待你验证',
  'source.needs_human': '待人工',
  'source.failed': '采集失败',
  'source.skipped': '策略跳过',
};

/**
 * A `source.failed` from S2 is an extraction failure, not a collection one:
 * the page was fetched, the model could not read it. Saying 「采集失败」 there
 * sends the operator to the crawler for a provider problem.
 */
export function sourceEventTypeLabel(type: string, stage: string | null = null): string {
  if (type === 'source.failed' && stage === 'S2') return '抽取失败';
  return SOURCE_EVENT_TYPE_LABEL[type] ?? type;
}

/**
 * Terminal run codes in the operator's words. The code stays visible in
 * parentheses so a bug report can still quote it, but a bare
 * 「LLM_UNAVAILABLE」 is not an instruction.
 */
export const FAILURE_CODE_LABEL: Readonly<Record<string, string>> = {
  DEADLINE_EXCEEDED: '超过本轮时间上限',
  QUOTA_EXCEEDED: '触发了检索/模型配额上限',
  STORAGE_FAILED: '数据库写入失败',
  CRAWL_UNAVAILABLE: '浏览器采集不可用',
  LLM_UNAVAILABLE: '模型不可用',
  INVALID_INPUT: '输入不合法',
  REPORT_INVALID: '报告未通过自检',
};

export function failureCodeLabel(code: string): string {
  const label = FAILURE_CODE_LABEL[code];
  return label === undefined ? code : `${label}（${code}）`;
}
