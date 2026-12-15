/**
 * 卡片 id 的唯一校验定义（manifest 校验、页面 RPC 通道、按需加载共用）：小写字母开头，小写字母、数字或连字符，
 * 最长 64 个字符。安装时能通过校验的卡片，按需加载与 RPC 一定也认。
 */
export const CARD_ID_MAX_LENGTH = 64;
export const CARD_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export function isCardId(value) {
  return typeof value === "string" && CARD_ID_PATTERN.test(value);
}
