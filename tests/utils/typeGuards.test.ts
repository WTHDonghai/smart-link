import { describe, expect, it } from 'vitest';
import { isRecord, isValidEntityId } from '@/src/utils/typeGuards';

/** 服务端模板主键为雪花 ID，超出 JS 安全整数范围，作为全链路不失真的回归样本 */
const SNOWFLAKE_TEMPLATE_ID = '1648173576341270529';

describe('isRecord (字典形态类型守卫)', () => {
  it('普通对象应判定为 Record（含空对象与 new Object）', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ orderId: '5035036081700000001' })).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
  });

  it('null、undefined 与原始类型应判定为非 Record', () => {
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord('{"orderId":1}')).toBe(false);
    expect(isRecord(5035036081700000001)).toBe(false);
    expect(isRecord(true)).toBe(false);
    expect(isRecord(Symbol('x'))).toBe(false);
  });

  it('数组与函数应判定为非 Record（与字典严格区分）', () => {
    expect(isRecord([])).toBe(false);
    expect(isRecord([{ orderId: '1' }])).toBe(false);
    expect(isRecord(() => {})).toBe(false);
  });
});

describe('isValidEntityId (雪花形态实体 ID 类型守卫)', () => {
  it('只接受字符串形态的纯十进制正整数 ID', () => {
    expect(isValidEntityId(SNOWFLAKE_TEMPLATE_ID)).toBe(true);
    expect(isValidEntityId('1')).toBe(true);
    for (const bad of ['', '0', '0123', '-1', '1.5', '1e3', '0x10', '12 34', 'abc']) {
      expect(isValidEntityId(bad)).toBe(false);
    }
  });

  it('显式拒绝 number：雪花 ID 在 JS 中早已失真，不得经隐式转换放行', () => {
    expect(isValidEntityId(Number(SNOWFLAKE_TEMPLATE_ID) as unknown)).toBe(false);
    expect(isValidEntityId(123 as unknown)).toBe(false);
  });
});
