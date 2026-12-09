/**
 * 美团协议清洗验证脚本：使用 MEITUAN_RAW_SAMPLE_ORDER 示例报文
 * 金额以 orderBasePriceModel.floorPrice.price 为权威来源
 */
import {
  DEFAULT_MEITUAN_PROTOCOL_SCHEMA,
  MEITUAN_RAW_SAMPLE_ORDER,
  cleanMeituanOrder,
} from '../src/services/protocols/meituanProtocol';
import type { OrderProtocolPricing } from '../src/types/template';

console.log('='.repeat(72));
console.log('美团订单协议清洗验证 (使用 MEITUAN_RAW_SAMPLE_ORDER 示例报文)');
console.log('='.repeat(72));

// ── 0. 示例报文关键原始值 ──
const d = MEITUAN_RAW_SAMPLE_ORDER.data as Record<string, unknown>;
const baseModel = d.orderBasePriceModel as Record<string, unknown>;
const fpModel = baseModel.floorPrice as Record<string, unknown>;

console.log('\n【原始报文关键金额字段】');
console.log(`  顶层 data.floorPrice          = ${d.floorPrice}  (分)`);
console.log(`  顶层 data.totalFee            = ${d.totalFee}  (分)`);
console.log(`  底价对象 floorPrice.price     = ${fpModel.price}  (分)  ← 权威来源`);
console.log(`  底价对象 floorPrice.originalPrice = ${fpModel.originalPrice}  (分)`);
console.log(`  OTA售价 data.price            = ${d.price}  (分)`);

// ── 1. Schema 清洗 (getTemplateVariables) ──
const channelOrder = cleanMeituanOrder(MEITUAN_RAW_SAMPLE_ORDER);
const vars = channelOrder.getTemplateVariables();

console.log('\n【1. Schema 清洗结果 — getTemplateVariables】');
console.log('-'.repeat(72));
for (const field of DEFAULT_MEITUAN_PROTOCOL_SCHEMA.fields) {
  const val = vars[field.key];
  const displayed =
    val === undefined ? '(undefined)' : typeof val === 'object' ? JSON.stringify(val) : String(val);
  const ok = field.required ? ' [必填✓]' : '';
  console.log(`  ${field.key.padEnd(14)} (${field.label}) ${field.transform.padEnd(12)} = ${displayed}${ok}`);
}

// ── 2. 投影 UnifiedOrderProtocol ──
const remark = '【自动入单】渠道无早，已由系统处理';
const unified = channelOrder.toUnifiedOrder(remark);
const b = unified.booking;
const pricingRows = (b.pricing as OrderProtocolPricing[])
  .map((p) => `      ${p.date}  ¥${p.price.toFixed(2)}`)
  .join('\n');

console.log('\n【2. 投影 UnifiedOrderProtocol — toUnifiedOrder】');
console.log('-'.repeat(72));
console.log(`  otaOrderId   : ${unified.otaOrderId}`);
console.log(`  otaChannel   : ${unified.otaChannel}`);
console.log(`  unitId       : ${unified.unitId}`);
console.log(`  unitName     : ${unified.unitName}`);
console.log(`  contact.name : ${unified.contact.name}`);
console.log(`  contact.mobile: ${unified.contact.mobile}`);
console.log(`  roomTypeName : ${b.roomTypeName}`);
console.log(`  roomTypeId   : ${b.roomTypeId}`);
console.log(`  rateCode     : ${b.rateCode}`);
console.log(`  arrival      : ${b.arrival}`);
console.log(`  departure    : ${b.departure}`);
console.log(`  nights       : ${b.nights}`);
console.log(`  quantity     : ${b.quantity}`);
console.log(`  totalPrice   : ¥${b.totalPrice.toFixed(2)}`);
console.log(`  floorPrice   : ${b.floorPrice === undefined ? '(undefined)' : `¥${b.floorPrice.toFixed(2)}`}`);
console.log(`  paytype      : ${b.paytype}`);
console.log('  pricing      :');
console.log(pricingRows);
console.log(`  remark       : ${unified.remark}`);

// ── 3. 断言清单 ──
const checks: Array<[string, boolean, string]> = [
  ['结算底价取底价对象 price=23900 → "239.00"', vars['floorPrice'] === '239.00', String(vars['floorPrice'])],
  ['中文别名 结算底价 同步 = "239.00"', vars['结算底价'] === '239.00', String(vars['结算底价'])],
  ['toUnifiedOrder.totalPrice = 239 (元)', b.totalPrice === 239, String(b.totalPrice)],
  ['toUnifiedOrder.floorPrice = 239 (元)', b.floorPrice === 239, String(b.floorPrice)],
  ['pricing 单行 2026-09-15 ¥239.00', JSON.stringify(b.pricing) === JSON.stringify([{ date: '2026-09-15', price: 239 }]), JSON.stringify(b.pricing)],
  ['orderNo = 5035036057245515034', vars['orderNo'] === '5035036057245515034', String(vars['orderNo'])],
  ['房型名称 = 豪华大床房', vars['房型名称'] === '豪华大床房', String(vars['房型名称'])],
  ['入住日期 = 2026-09-15', vars['入住日期'] === '2026-09-15', String(vars['入住日期'])],
  ['付款方式 = 预付', b.paytype === '预付', String(b.paytype)],
  ['rawPayload 原样存档透传', unified.rawPayload === MEITUAN_RAW_SAMPLE_ORDER, '同引用'],
];

console.log('\n【3. 断言清单】');
console.log('-'.repeat(72));
let pass = 0;
for (const [name, ok, actual] of checks) {
  console.log(`  ${ok ? '✅ PASS' : '❌ FAIL'}  ${name}${ok ? '' : `  (实际: ${actual})`}`);
  if (ok) pass += 1;
}
console.log('-'.repeat(72));
console.log(`结果: ${pass}/${checks.length} 通过`);
if (pass !== checks.length) process.exit(1);
