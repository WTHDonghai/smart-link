/**
 * 类型守卫：判断值是否为非数组的普通对象（字典形态的 JSON 记录）。
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 判定是否为服务端可接受的实体 ID：必须是字符串形态的纯十进制数字、首位非 0。
 * 显式拒绝 number：雪花 ID 在 JS 中早已失真，经 RegExp.test 的隐式转换会把失真值放行。
 */
export function isValidEntityId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value);
}
