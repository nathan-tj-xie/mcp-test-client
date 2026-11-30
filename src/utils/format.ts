/**
 * 截断文本用于观测摘要或列表预览；可选去除首尾空白
 */
export function truncatePreview(
  text: string,
  maxLen = 120,
  options?: { trim?: boolean },
): string {
  const source = options?.trim ? text.trim() : text;
  if (source.length <= maxLen) return source;
  return `${source.slice(0, maxLen)}...`;
}

/**
 * 脱敏令牌文本为前后保留的短预览，避免完整令牌直接出现在摘要字段中
 */
export function maskTokenPreview(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 16) return `${trimmed.slice(0, 4)}***`;
  return `${trimmed.slice(0, 10)}...${trimmed.slice(-6)}`;
}
