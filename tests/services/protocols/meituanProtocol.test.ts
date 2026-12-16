import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MEITUAN_PROTOCOL_SCHEMA,
  MEITUAN_RAW_SAMPLE_ORDER,
  MeituanOrderProtocol,
  cleanMeituanOrder,
} from '../../../src/services/protocols/meituanProtocol';
import { cleanChannelOrder } from '../../../src/services/protocols';
import { buildImportPayloadFromUnifiedOrder } from '../../../src/utils/template/orderPayloadTransformer';
import { renderRemarkFromVariables } from '../../../src/utils/template/orderPayloadTransformer';
import type { ChannelProtocolSchema } from '../../../src/types/template';

describe('meituanProtocol (Channel Protocol & Unified Import Baseline)', () => {
  describe('DEFAULT_MEITUAN_PROTOCOL_SCHEMA', () => {
    it('should declare valid channel code and required fields', () => {
      expect(DEFAULT_MEITUAN_PROTOCOL_SCHEMA.channelCode).toBe('MEITUAN');
      expect(DEFAULT_MEITUAN_PROTOCOL_SCHEMA.channelId).toBe('meituan');
      expect(DEFAULT_MEITUAN_PROTOCOL_SCHEMA.fields.length).toBeGreaterThanOrEqual(15);

      const requiredKeys = DEFAULT_MEITUAN_PROTOCOL_SCHEMA.fields
        .filter((f) => f.required)
        .map((f) => f.key);

      expect(requiredKeys).toContain('orderNo');
      expect(requiredKeys).toContain('roomName');
      expect(requiredKeys).toContain('checkInDate');
      expect(requiredKeys).toContain('checkOutDate');
      expect(requiredKeys).toContain('floorPrice');
    });
  });

  describe('cleanMeituanOrder & MeituanOrderProtocol', () => {
    it('should throw Fail-Fast error on null or non-object raw payload', () => {
      expect(() => cleanMeituanOrder(null)).toThrow('美团订单原始报文为空或非合法对象');
      expect(() => cleanMeituanOrder('not-json')).toThrow('美团订单原始报文为空或非合法对象');
    });

    it('should clean MEITUAN_RAW_SAMPLE_ORDER correctly using DEFAULT_MEITUAN_PROTOCOL_SCHEMA', () => {
      const channelOrder = cleanMeituanOrder(MEITUAN_RAW_SAMPLE_ORDER);

      expect(channelOrder).toBeInstanceOf(MeituanOrderProtocol);
      expect(channelOrder.channelCode).toBe('MEITUAN');

      // 1. 验证模版变量输出 (getTemplateVariables)
      const vars = channelOrder.getTemplateVariables();
      expect(vars['美团单号']).toBe('5035036057245515034');
      expect(vars['orderNo']).toBe('5035036057245515034');
      expect(vars['房型名称']).toBe('豪华大床房');
      expect(vars['roomName']).toBe('豪华大床房');
      expect(vars['入住人']).toBe('巨*');
      expect(vars['guestName']).toBe('巨*');
      expect(vars['结算底价']).toBe('239.00');
      expect(vars['floorPrice']).toBe('239.00');
      expect(vars['入住日期']).toBe('2026-09-15');
      expect(vars['离店日期']).toBe('2026-09-16');
      expect(vars['早餐说明']).toBe('不含早');
      expect(vars['特色权益']).toBe('延迟退房至 14:00，共 1 间');
      expect(vars['是否含权益']).toBe(true);
      expect(vars['取消规则']).toBe('【不含早】2026-09-15 18:00:00前可取消');
      expect(vars.cancelRule).toBe('【不含早】2026-09-15 18:00:00前可取消');
      expect(vars['发票要求']).toBe('若客人索取发票，请贵酒店开具，参考开票金额：¥265.55');

      // 付款方式：字典值 data.paymentType=0 必须按含义转换为中文，key 与 label 双变量同步归一
      expect(vars['paytype']).toBe('预付');
      expect(vars['付款方式']).toBe('预付');

      // 2. 验证向统一导入协议投影 (toUnifiedOrder)
      const unified = channelOrder.toUnifiedOrder('这是已渲染的备注');
      expect(unified.otaOrderId).toBe('5035036057245515034');
      expect(unified.otaChannel).toBe('MEITUAN');
      expect(unified.unitId).toBe('1533758592');
      expect(unified.unitName).toBe('西软度假酒店');
      expect(unified.contact.name).toBe('巨*');
      expect(unified.contact.mobile).toBe('13888889999');
      expect(unified.booking.roomTypeName).toBe('豪华大床房');
      expect(unified.booking.roomTypeId).toBe('2532714518'); // goodsId
      expect(unified.booking.arrival).toBe('2026-09-15');
      expect(unified.booking.departure).toBe('2026-09-16');
      expect(unified.booking.nights).toBe(1);
      expect(unified.booking.totalPrice).toBe(239);
      expect(unified.booking.floorPrice).toBe(239);
      expect(unified.booking.paytype).toBe('预付');
      expect(unified.booking.pricing).toEqual([
        { date: '2026-09-15', price: 239 },
      ]);
      expect(unified.remark).toBe('这是已渲染的备注');
      expect(unified.rawPayload).toBe(MEITUAN_RAW_SAMPLE_ORDER);
    });

    it('should throw ProtocolNormalizationError when required fields are missing', () => {
      const brokenPayload = {
        data: {
          // 缺少 orderId, roomName, checkInDateString, checkOutDateString, floorPrice
          someRandomField: 123,
        },
      };

      expect(() => cleanMeituanOrder(brokenPayload)).toThrow('[协议漂移告警]');
    });

    it('should support custom schema if provided', () => {
      const customSchema: ChannelProtocolSchema = {
        channelId: 'meituan_custom',
        channelCode: 'MEITUAN',
        version: '1.0',
        updatedAt: '2026-09-21',
        fields: [
          {
            key: 'orderNo',
            label: '美团单号',
            path: 'customId',
            category: 'basic',
            transform: 'string',
            enabled: true,
            required: true,
          },
          {
            key: 'roomTypeId',
            label: '房型商品ID',
            path: 'data.goodsId',
            category: 'hotel',
            transform: 'string',
            enabled: true,
          },
          {
            key: 'rateCode',
            label: '价格方案',
            path: 'data.ratePlanName',
            category: 'hotel',
            transform: 'string',
            enabled: true,
          },
          {
            key: 'paytype',
            label: '支付方式',
            path: 'data.paymentType',
            category: 'finance',
            transform: 'payType',
            enabled: true,
          },
        ],
      };

      const customPayload = {
        customId: 'CUSTOM-999',
        data: {
          goodsId: 'GOODS-CUSTOM-1',
          ratePlanName: '自定义特惠方案',
          paymentType: 0,
          roomName: '自定义大床房',
          checkInDateString: '2026-10-01',
          checkOutDateString: '2026-10-02',
          floorPrice: 20000,
        },
      };

      const order = cleanMeituanOrder(customPayload, customSchema);
      expect(order.getTemplateVariables()['orderNo']).toBe('CUSTOM-999');
      expect(order.toUnifiedOrder('').otaOrderId).toBe('CUSTOM-999');
      expect(order.toUnifiedOrder('').booking.roomTypeId).toBe('GOODS-CUSTOM-1');
      expect(order.toUnifiedOrder('').booking.rateCode).toBe('自定义特惠方案');
      expect(order.toUnifiedOrder('').booking.paytype).toBe('预付');
    });

    it('should derive UnifiedOrderProtocol strictly from context when raw is empty object', () => {
      const pureContext = {
        orderNo: 'MT-10086',
        unitId: 'UNIT-999',
        unitName: '测试酒店',
        guestName: '张三',
        contactPhone: '13912345678',
        roomName: '豪华湖景房',
        roomTypeId: 'ROOM-888',
        rateCode: 'PROMO_BAR',
        paytype: '预付',
        checkInDate: '2026-11-01',
        checkOutDate: '2026-11-03',
        nights: 2,
        roomCount: 1,
        floorPrice: 600,
        pricing: [
          { date: '2026-11-01', price: 300 },
          { date: '2026-11-02', price: 300 },
        ],
      };

      const protocol = new MeituanOrderProtocol(pureContext, {});
      const unified = protocol.toUnifiedOrder('自动备注');

      expect(unified.otaOrderId).toBe('MT-10086');
      expect(unified.unitId).toBe('UNIT-999');
      expect(unified.unitName).toBe('测试酒店');
      expect(unified.contact.name).toBe('张三');
      expect(unified.contact.mobile).toBe('13912345678');
      expect(unified.booking.roomTypeName).toBe('豪华湖景房');
      expect(unified.booking.roomTypeId).toBe('ROOM-888');
      expect(unified.booking.rateCode).toBe('PROMO_BAR');
      expect(unified.booking.paytype).toBe('预付');
      expect(unified.booking.arrival).toBe('2026-11-01');
      expect(unified.booking.departure).toBe('2026-11-03');
      expect(unified.booking.nights).toBe(2);
      expect(unified.booking.totalPrice).toBe(600);
      expect(unified.booking.floorPrice).toBe(600);
      expect(unified.booking.pricing).toEqual([
        { date: '2026-11-01', price: 300 },
        { date: '2026-11-02', price: 300 },
      ]);
      expect(unified.remark).toBe('自动备注');
      expect(unified.rawPayload).toEqual({});
    });

    it('should derive UnifiedOrderProtocol from Chinese alias context keys', () => {
      const chineseContext = {
        美团单号: 'MT-ALIAS-1',
        门店ID: 'UNIT-CH-1',
        门店名称: '中文测试酒店',
        入住人: '李四',
        真实联系电话: '13700001111',
        房型名称: '静谧大床房',
        房型商品ID: 'GOODS-CH-1',
        价格方案: 'BAR',
        支付方式: '预付',
        入住日期: '2026-12-01',
        离店日期: '2026-12-02',
        结算底价: 180,
      };

      const protocol = new MeituanOrderProtocol(chineseContext, {});
      const unified = protocol.toUnifiedOrder('别名备注');

      expect(unified.otaOrderId).toBe('MT-ALIAS-1');
      expect(unified.unitId).toBe('UNIT-CH-1');
      expect(unified.unitName).toBe('中文测试酒店');
      expect(unified.contact.name).toBe('李四');
      expect(unified.contact.mobile).toBe('13700001111');
      expect(unified.booking.roomTypeName).toBe('静谧大床房');
      expect(unified.booking.roomTypeId).toBe('GOODS-CH-1');
      expect(unified.booking.rateCode).toBe('BAR');
      expect(unified.booking.paytype).toBe('预付');
      expect(unified.booking.arrival).toBe('2026-12-01');
      expect(unified.booking.departure).toBe('2026-12-02');
      expect(unified.booking.nights).toBe(1);
      expect(unified.booking.totalPrice).toBe(180);
      expect(unified.booking.pricing).toEqual([
        { date: '2026-12-01', price: 180 },
      ]);
    });

    it('should extract pricing strictly from roomNightPriceModels.orderBasePriceModel.floorPrice.price', () => {
      const realPayload = {
        data: {
          orderId: '5035036080553098350',
          goodsId: '3803962976768182158',
          ratePlanName: '美团会员特惠',
          paymentType: 0,
          roomName: '安澜大床客房[错峰出游]',
          checkInDateString: '2026-09-29 00:00:00',
          checkOutDateString: '2026-09-30 00:00:00',
          floorPrice: 29540,
          price: 35168,
          roomNightPriceModels: [
            {
              date: 1790611200000,
              dateStr: '2026-09-29 00:00:00',
              paymentUnitId: '3803962976768182158',
              orderBasePriceModel: {
                floorPrice: { originalPrice: 41272, price: 29540 },
                salePrice: { originalPrice: 46900, price: 35168 },
              },
            },
          ],
          // 旧版 priceInfo 明细故意写成不同金额，验证其不再作为每日价格来源
          priceInfo: [
            {
              commission: 5628,
              date: 1790611200000,
              dateString: '2026-09-29 00:00:00',
              floorPrice: 12345,
              paymentUnitId: '3803962976768182158',
              price: 35168,
              subRatio: 1200,
            },
          ],
        },
      };

      const channelOrder = cleanMeituanOrder(realPayload);
      const unified = channelOrder.toUnifiedOrder('');

      expect(unified.booking.roomTypeId).toBe('3803962976768182158');
      expect(unified.booking.rateCode).toBe('美团会员特惠');
      expect(unified.booking.paytype).toBe('预付');

      expect(unified.booking.totalPrice).toBe(295.4);
      expect(unified.booking.floorPrice).toBe(295.4);
      expect(unified.booking.pricing).toEqual([
        { date: '2026-09-29', price: 295.4 },
      ]);
    });

    it('should build import payload from meituanRealOrder.json with roomNightPriceModels pricing', () => {
      const rawPayload = JSON.parse(
        readFileSync(resolve(__dirname, '../../fixtures/meituanRealOrder.json'), 'utf-8')
      );

      const channelOrder = cleanMeituanOrder(rawPayload);
      const unified = channelOrder.toUnifiedOrder('【自动入单】渠道无早，已由系统处理');
      const importPayload = buildImportPayloadFromUnifiedOrder(unified, unified.unitId ?? null);

      expect(unified.booking.pricing).toEqual([
        { date: '2026-09-29', price: 295.4 },
      ]);
      expect(importPayload).toMatchObject({
        extUnitCode: '781913923',
        orders: [
          {
            otaOrderId: '5035036080553098350',
            otaChannel: 'MEITUAN',
            booking: {
              arrival: '2026-09-29',
              departure: '2026-09-30',
              nights: 1,
              quantity: 1,
              totalPrice: 295.4,
              pricing: [{ date: '2026-09-29', price: 295.4 }],
            },
          },
        ],
      });
    });

    it('结算金额应以 orderBasePriceModel.floorPrice.price 为权威来源，覆盖顶层冗余副本', () => {
      const conflictingPayload = {
        data: {
          orderId: 'MT-FLOORPRICE-AUTH-1',
          goodsId: 'GOODS-FP-1',
          ratePlanName: '美团会员特惠',
          paymentType: 0,
          roomName: '豪华大床房',
          checkInDateString: '2026-09-29 00:00:00',
          checkOutDateString: '2026-09-30 00:00:00',
          floorPrice: 41272, // 顶层冗余副本与底价对象不一致
          price: 46900,
          orderBasePriceModel: {
            floorPrice: {
              originalPrice: 41272,
              originalPriceLocal: 0,
              price: 29540, // 权威结算底价
              priceDesc: '',
              priceLocal: 0,
              showOriginalPrice: true,
            },
          },
          priceInfo: [
            { dateString: '2026-09-29 00:00:00', floorPrice: 29540, price: 46900 },
          ],
        },
      };

      const channelOrder = cleanMeituanOrder(conflictingPayload);
      const vars = channelOrder.getTemplateVariables();
      expect(vars['floorPrice']).toBe('295.40');
      expect(vars['结算底价']).toBe('295.40');

      const unified = channelOrder.toUnifiedOrder('');
      expect(unified.booking.totalPrice).toBe(295.4);
      expect(unified.booking.floorPrice).toBe(295.4);
      expect(unified.booking.pricing).toEqual([
        { date: '2026-09-29', price: 295.4 },
      ]);
    });

    it('顶层 floorPrice 缺失时应从 orderBasePriceModel.floorPrice.price 补齐，优先于 totalFee/price', () => {
      const missingTopLevelPayload = {
        data: {
          orderId: 'MT-FLOORPRICE-FILL-1',
          goodsId: 'GOODS-FP-2',
          ratePlanName: '美团会员特惠',
          paymentType: 0,
          roomName: '豪华大床房',
          checkInDateString: '2026-09-15 00:00:00',
          checkOutDateString: '2026-09-16 00:00:00',
          totalFee: 26555, // 不得优先于底价对象
          price: 26555,
          orderBasePriceModel: {
            floorPrice: {
              originalPrice: 23900,
              originalPriceLocal: 0,
              price: 23900,
              priceDesc: '',
              priceLocal: 0,
              showOriginalPrice: false,
            },
          },
        },
      };

      const channelOrder = cleanMeituanOrder(missingTopLevelPayload);
      const vars = channelOrder.getTemplateVariables();
      expect(vars['floorPrice']).toBe('239.00');

      const unified = channelOrder.toUnifiedOrder('');
      expect(unified.booking.totalPrice).toBe(239);
      expect(unified.booking.floorPrice).toBe(239);
      expect(unified.booking.pricing).toEqual([
        { date: '2026-09-15', price: 239 },
      ]);
    });

    it('should keep only the first roomNightPriceModels row per date for multi-room duplicate daily details', () => {
      const multiRoomPayload = {
        data: {
          orderId: '5035036080553098350',
          goodsId: '3803962976768182158',
          ratePlanName: '美团会员特惠',
          paymentType: 0,
          roomName: '安澜大床客房[错峰出游]',
          checkInDateString: '2026-09-29 00:00:00',
          checkOutDateString: '2026-10-01 00:00:00',
          roomCount: 2,
          floorPrice: 59080,
          price: 70336,
          roomNightPriceModels: [
            { dateStr: '2026-09-29 00:00:00', orderBasePriceModel: { floorPrice: { price: 29540 } } },
            { dateStr: '2026-09-29 00:00:00', orderBasePriceModel: { floorPrice: { price: 29541 } } }, // 第二间房同日重复行
            { dateStr: '2026-09-30 00:00:00', orderBasePriceModel: { floorPrice: { price: 29540 } } },
            { dateStr: '2026-09-30 00:00:00', orderBasePriceModel: { floorPrice: { price: 29541 } } },
          ],
          // 旧版 priceInfo 金额错误，必须被忽略
          priceInfo: [
            { dateString: '2026-09-29 00:00:00', floorPrice: 12345 },
            { dateString: '2026-09-30 00:00:00', floorPrice: 12345 },
          ],
        },
      };

      const unified = cleanMeituanOrder(multiRoomPayload).toUnifiedOrder('');

      expect(unified.booking.pricing).toEqual([
        { date: '2026-09-29', price: 295.4 },
        { date: '2026-09-30', price: 295.4 },
      ]);
    });

    it('should ignore legacy priceInfo pricing when roomNightPriceModels is absent', () => {
      const legacyPayload = {
        data: {
          orderId: 'MT-LEGACY-PRICE-1',
          goodsId: 'GOODS-LEGACY-1',
          ratePlanName: '美团会员特惠',
          paymentType: 0,
          roomName: '豪华大床房',
          checkInDateString: '2026-09-29 00:00:00',
          checkOutDateString: '2026-10-01 00:00:00',
          floorPrice: 59080,
          priceInfo: [
            { dateString: '2026-09-29 00:00:00', floorPrice: 12345 },
            { dateString: '2026-09-30 00:00:00', floorPrice: 12345 },
          ],
        },
      };

      const unified = cleanMeituanOrder(legacyPayload).toUnifiedOrder('');

      // 旧 priceInfo 不再参与计算，按总价 590.80 / 2 晚平摊
      expect(unified.booking.pricing).toEqual([
        { date: '2026-09-29', price: 295.4 },
        { date: '2026-09-30', price: 295.4 },
      ]);
    });

    it('should normalize paymentType dictionary code 1 to 现付 across key and label template variables', () => {
      const postpaidOrder = {
        ...MEITUAN_RAW_SAMPLE_ORDER,
        data: {
          ...MEITUAN_RAW_SAMPLE_ORDER.data,
          paymentType: 1,
        },
      };

      const vars = cleanMeituanOrder(postpaidOrder).getTemplateVariables();
      expect(vars['paytype']).toBe('现付');
      expect(vars['付款方式']).toBe('现付');
      expect(cleanMeituanOrder(postpaidOrder).toUnifiedOrder('').booking.paytype).toBe('现付');
    });

    it('should normalize paymentType dictionary code 2 (美团面付/到店现付) to 现付 across key and label template variables', () => {
      const onsitePostpaidOrder = {
        ...MEITUAN_RAW_SAMPLE_ORDER,
        data: {
          ...MEITUAN_RAW_SAMPLE_ORDER.data,
          paymentType: 2,
        },
      };

      const vars = cleanMeituanOrder(onsitePostpaidOrder).getTemplateVariables();
      expect(vars['paytype']).toBe('现付');
      expect(vars['付款方式']).toBe('现付');
      expect(cleanMeituanOrder(onsitePostpaidOrder).toUnifiedOrder('').booking.paytype).toBe('现付');
    });

    it('should throw Fail-Fast error on unrecognized paymentType dictionary code', () => {
      const corruptedOrder = {
        ...MEITUAN_RAW_SAMPLE_ORDER,
        data: {
          ...MEITUAN_RAW_SAMPLE_ORDER.data,
          paymentType: 9,
        },
      };

      expect(() => cleanMeituanOrder(corruptedOrder)).toThrow(
        '[Filter Error] 无法识别的支付方式字典值: 9'
      );
    });
  });

  describe('multi-rights wildcard projection (权益列表全量渲染)', () => {
    /** 通用权益模板：方案落地形态 {{#if hasRights}}权益：{{data.rightsNames.*}}{{/if}} */
    const RIGHTS_TEMPLATE = '{{#if hasRights}}权益：{{data.rightsNames.*}}{{/if}}';

    it('真实夹具订单 (meituanRealOrder.json) 无权益时应输出空串并回退原始备注', () => {
      const rawPayload = JSON.parse(
        readFileSync(resolve(__dirname, '../../fixtures/meituanRealOrder.json'), 'utf-8')
      );
      // 该真实订单为已取消单，权益列表为空
      expect(rawPayload.data.rightsModelList).toEqual([]);

      const vars = cleanMeituanOrder(rawPayload).getTemplateVariables();
      expect(vars['hasRights']).toBe(false);
      expect(vars['是否含权益']).toBe(false);
      expect(vars['rightsDesc']).toBe('');
      expect(vars['rightsNames']).toBe('');

      expect(renderRemarkFromVariables(vars, RIGHTS_TEMPLATE, '')).toBe('');
      expect(renderRemarkFromVariables(vars, RIGHTS_TEMPLATE, '客人原始备注')).toBe('客人原始备注');
    });

    it('真实夹具订单 (meituanRescheduleDetail.json) 权益描述为空时 rightsNames 仍应命中', () => {
      // 真实改期单：rightsModelList 含「无忧取消」权益，但 rightsServiceDesc 为空串
      const rawPayload = JSON.parse(
        readFileSync(resolve(__dirname, '../../fixtures/meituanRescheduleDetail.json'), 'utf-8')
      );
      expect(rawPayload.data.rightsNames).toEqual(['无忧取消']);
      expect(rawPayload.data.rightsModelList[0].rightsServiceDesc).toBe('');

      const vars = cleanMeituanOrder(rawPayload).getTemplateVariables();
      expect(vars['hasRights']).toBe(true);
      expect(vars['是否含权益']).toBe(true);
      // 描述为空串，通配符投影过滤空值后为空
      expect(vars['rightsDesc']).toBe('');
      // 名称列表不受影响，方案模板仍可正常渲染权益行
      expect(vars['rightsNames']).toBe('无忧取消');
      expect(vars['权益名称']).toBe('无忧取消');

      expect(renderRemarkFromVariables(vars, RIGHTS_TEMPLATE, '')).toBe('权益：无忧取消');
    });

    it('真实夹具订单 (meituan028466.json) 4 项权益应全量提取名称与描述 (、拼接)', () => {
      // 2026-12-16 真实在住单，平铺报文（无 data 包裹层），4 项权益描述均非空
      const rawPayload = JSON.parse(
        readFileSync(resolve(__dirname, '../../fixtures/meituan028466.json'), 'utf-8')
      );

      const vars = cleanMeituanOrder(rawPayload).getTemplateVariables();
      expect(vars['hasRights']).toBe(true);
      expect(vars['是否含权益']).toBe(true);
      expect(vars['rightsNames']).toBe('免费兑早餐、延迟退房、提前入住、住就送·外卖券');
      expect(vars['权益名称']).toBe('免费兑早餐、延迟退房、提前入住、住就送·外卖券');
      expect(vars['rightsDesc']).toBe(
        '2026/12/17 提供 2 份、延迟退房至 14:00，共 1 间、最多提前4小时，共 1 间、用户入住后，系统发放1张10元外卖券'
      );
      expect(vars['特色权益']).toBe(
        '2026/12/17 提供 2 份、延迟退房至 14:00，共 1 间、最多提前4小时，共 1 间、用户入住后，系统发放1张10元外卖券'
      );

      // 权益描述全量模板（rightsServiceDesc 为美团权益详情的权威展示字段）
      const descTemplate = '{{#if hasRights}}权益：{{data.rightsModelList[*].rightsServiceDesc}}{{/if}}';
      expect(
        renderRemarkFromVariables(vars, descTemplate, '')
      ).toBe('权益：2026/12/17 提供 2 份、延迟退房至 14:00，共 1 间、最多提前4小时，共 1 间、用户入住后，系统发放1张10元外卖券');
      expect(renderRemarkFromVariables(vars, RIGHTS_TEMPLATE, '')).toBe(
        '权益：免费兑早餐、延迟退房、提前入住、住就送·外卖券'
      );
    });

    it('端到端验收：极简单行模板「入离日期|底价|权益」在三份真实夹具上的渲染形态', () => {
      // 用户确认的配置模板：变体 B（极简单行），无权益时「| 权益:…」段整体消失
      const compactTemplate =
        '{{入住离店日期}} | ¥{{结算底价}}{{#if hasRights}} | 权益：{{data.rightsNames.*}}{{/if}}';
      const loadFixture = (name: string) =>
        JSON.parse(readFileSync(resolve(__dirname, `../../fixtures/${name}`), 'utf-8'));

      // ① meituan028466.json：4 项权益在住单
      const vars4Rights = cleanMeituanOrder(loadFixture('meituan028466.json')).getTemplateVariables();
      expect(renderRemarkFromVariables(vars4Rights, compactTemplate, '')).toBe(
        '2026-12-16至2026-12-17 | ¥290.24 | 权益：免费兑早餐、延迟退房、提前入住、住就送·外卖券'
      );

      // ② meituanRescheduleDetail.json：1 项权益改期单（描述为空，rightsNames 命中）
      const varsReschedule = cleanMeituanOrder(loadFixture('meituanRescheduleDetail.json')).getTemplateVariables();
      expect(renderRemarkFromVariables(varsReschedule, compactTemplate, '')).toBe(
        '2026-07-31至2026-08-01 | ¥414.00 | 权益：无忧取消'
      );

      // ③ meituanRealOrder.json：无权益取消单，「| 权益：…」段整体消失
      const varsNoRights = cleanMeituanOrder(loadFixture('meituanRealOrder.json')).getTemplateVariables();
      expect(renderRemarkFromVariables(varsNoRights, compactTemplate, '')).toBe(
        '2026-09-29至2026-09-30 | ¥295.40'
      );
    });

    const multiRightsPayload = {
      ...MEITUAN_RAW_SAMPLE_ORDER,
      data: {
        ...MEITUAN_RAW_SAMPLE_ORDER.data,
        rightsModelList: [
          {
            rightsCode: 'YCTF',
            rightsId: '6000',
            rightsName: '延迟退房',
            rightsServiceDesc: '延迟退房至 14:00，共 1 间',
            rightsItemModelList: [],
          },
          {
            rightsCode: 'ZWJF',
            rightsId: '6001',
            rightsName: '双早',
            rightsServiceDesc: '含双人自助早餐',
            rightsItemModelList: [],
          },
          {
            rightsCode: 'JPSJ',
            rightsId: '6002',
            rightsName: '机场接送',
            rightsServiceDesc: '免费接送机服务 1 次',
            rightsItemModelList: [],
          },
        ],
        rightsNames: ['延迟退房', '双早', '机场接送'],
      },
    };

    it('rightsDesc 应以通配符投影全量提取所有权益项描述 (、拼接)', () => {
      const vars = cleanMeituanOrder(multiRightsPayload).getTemplateVariables();
      expect(vars['rightsDesc']).toBe('延迟退房至 14:00，共 1 间、含双人自助早餐、免费接送机服务 1 次');
      expect(vars['特色权益']).toBe('延迟退房至 14:00，共 1 间、含双人自助早餐、免费接送机服务 1 次');
      expect(vars['rightsNames']).toBe('延迟退房、双早、机场接送');
      expect(vars['权益名称']).toBe('延迟退房、双早、机场接送');
      expect(vars['hasRights']).toBe(true);
      expect(vars['是否含权益']).toBe(true);
    });

    it('{{#if hasRights}}权益：{{data.rightsNames.*}}{{/if}} 模板应整体拼接渲染全部权益', () => {
      const channelOrder = cleanMeituanOrder(multiRightsPayload);
      const remark = renderRemarkFromVariables(channelOrder.getTemplateVariables(), RIGHTS_TEMPLATE, '');
      expect(remark).toBe('权益：延迟退房、双早、机场接送');
    });

    it('无权益订单渲染该模板时应输出空串并回退原始备注', () => {
      const noRightsPayload = {
        ...MEITUAN_RAW_SAMPLE_ORDER,
        data: {
          ...MEITUAN_RAW_SAMPLE_ORDER.data,
          rightsModelList: [],
          rightsNames: [],
        },
      };
      const channelOrder = cleanMeituanOrder(noRightsPayload);
      const vars = channelOrder.getTemplateVariables();
      expect(vars['hasRights']).toBe(false);
      expect(vars['rightsDesc']).toBe('');
      expect(vars['rightsNames']).toBe('');

      const template = '{{#if hasRights}}权益：{{data.rightsNames.*}}{{/if}}';
      expect(renderRemarkFromVariables(vars, RIGHTS_TEMPLATE, '')).toBe('');
      // 整体模板渲染为空时，renderRemarkFromVariables 应回退至渠道原始备注
      expect(renderRemarkFromVariables(vars, RIGHTS_TEMPLATE, '客人原始备注')).toBe('客人原始备注');
    });
  });

  describe('cleanChannelOrder (Channel Router)', () => {    it('should dispatch MEITUAN channel code to cleanMeituanOrder', () => {
      const channelOrder = cleanChannelOrder('MEITUAN', MEITUAN_RAW_SAMPLE_ORDER);
      expect(channelOrder).toBeInstanceOf(MeituanOrderProtocol);
      expect(channelOrder.channelCode).toBe('MEITUAN');
    });

    it('全部美团系别名变体应经全局归一化收敛为规范码 (MTBIZ / MEITUAN_BUSINESS / MEITUANBIZ → MEITUANBIZ)', () => {
      for (const alias of ['MTBIZ', 'MEITUAN_BUSINESS', 'MEITUANBIZ', 'meituanbiz']) {
        const channelOrder = cleanChannelOrder(alias, MEITUAN_RAW_SAMPLE_ORDER);
        expect(channelOrder).toBeInstanceOf(MeituanOrderProtocol);
        expect(channelOrder.channelCode).toBe('MEITUANBIZ');
      }
    });

    it('should throw error for unsupported channel code', () => {
      expect(() => cleanChannelOrder('UNKNOWN_CHANNEL', {})).toThrow(
        '[ProtocolRouter] 暂未实现渠道「UNKNOWN_CHANNEL」的订单协议清洗器'
      );
    });
  });
});
