import React, { useMemo, useState } from 'react';
import {
  Search,
  RotateCcw,
  X,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  SlidersHorizontal,
} from 'lucide-react';
import { SearchableSelect, type SelectOption } from '../common/SearchableSelect';
import { ORDER_TYPE_OPTIONS, buildActiveOrderFilterChips } from '@/src/utils/orderHelpers';
import type { ToolkitOrderFilters } from '@/src/types';

export { ORDER_TYPE_OPTIONS };

export const ORDER_STATUS_OPTIONS: SelectOption[] = [
  { label: '待确认', value: 'PENDING' },
  { label: '已导入', value: 'SUCCESS' },
  { label: '失败', value: 'FAILED' },
  { label: '已取消', value: 'CANCEL' },
  { label: '导入中', value: 'IMPORTING' },
];

export type OrderFilterValues = Pick<
  ToolkitOrderFilters,
  'unitId' | 'otaChannel' | 'status' | 'orderType' | 'otaOrderId' | 'contactName' | 'createdStart' | 'createdEnd'
>;

export interface OrderFilterBarProps {
  filters: OrderFilterValues;
  onFilterChange: (patch: Partial<OrderFilterValues>) => void;
  hotelOptions?: SelectOption[];
  channelOptions?: SelectOption[];
  onSearch: () => void;
  onReset: () => void;
  loading?: boolean;
  defaultCollapsed?: boolean;
}

export const OrderFilterBar: React.FC<OrderFilterBarProps> = ({
  filters,
  onFilterChange,
  hotelOptions = [],
  channelOptions = [],
  onSearch,
  onReset,
  loading = false,
  defaultCollapsed = false,
}) => {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);

  const {
    unitId,
    otaChannel,
    status,
    orderType,
    otaOrderId,
    contactName,
    createdStart,
    createdEnd,
  } = filters;

  const activeChips = useMemo(
    () =>
      buildActiveOrderFilterChips(filters, {
        hotelOptions,
        channelOptions,
        statusOptions: ORDER_STATUS_OPTIONS,
        typeOptions: ORDER_TYPE_OPTIONS,
      }),
    [filters, hotelOptions, channelOptions]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      onSearch();
    }
  };

  if (collapsed) {
    return (
      <div
        className="bg-white px-3 py-2 rounded-xl border border-[#dce9ff] shadow-2xs shrink-0 flex items-center justify-between gap-2.5"
        role="search"
        aria-label="订单筛选与搜索"
        data-collapsed="true"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#0b1c30] shrink-0">
            <SlidersHorizontal className="w-3.5 h-3.5 text-[#004ac6]" />
            <span>条件筛选</span>
          </div>

          {activeChips.length > 0 ? (
            <div className="flex items-center gap-1.5 min-w-0 overflow-hidden">
              <span className="text-[11px] font-mono font-semibold text-[#004ac6] bg-[#eff4ff] border border-[#dce9ff] px-1.5 py-0.5 rounded-full shrink-0">
                已选 {activeChips.length} 项
              </span>
              {activeChips.slice(0, 3).map((chip) => (
                <span
                  key={chip.key}
                  className="inline-flex items-center gap-1 text-[11px] text-[#434655] bg-[#f8f9ff] border border-[#e2e8f0] px-2 py-0.5 rounded-md truncate max-w-[180px]"
                  title={`${chip.label}: ${chip.value}`}
                >
                  <span className="text-[#737686] shrink-0">{chip.label}:</span>
                  <span className="font-medium text-[#0b1c30] truncate">{chip.value}</span>
                </span>
              ))}
              {activeChips.length > 3 && (
                <span className="text-[11px] text-[#737686] shrink-0">
                  +{activeChips.length - 3}
                </span>
              )}
            </div>
          ) : (
            <span className="text-xs text-[#737686] truncate">展开后可按酒店、渠道、订单号或日期筛选</span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {activeChips.length > 0 && (
            <button
              type="button"
              onClick={onReset}
              disabled={loading}
              className="h-7 px-2.5 bg-white hover:bg-[#eff4ff] text-[#434655] hover:text-[#0b1c30] border border-[#dce9ff] rounded-lg text-xs font-medium transition-colors cursor-pointer select-none inline-flex items-center gap-1 disabled:opacity-50"
            >
              <RotateCcw className="w-3 h-3" />
              <span>重置</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            aria-expanded="false"
            title="展开筛选栏"
            className="h-7 px-2.5 bg-[#eff4ff] hover:bg-[#dce9ff] text-[#004ac6] border border-[#dce9ff] rounded-lg text-xs font-medium transition-colors cursor-pointer select-none inline-flex items-center gap-1"
          >
            <span>展开筛选</span>
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="bg-white px-3 py-2.5 rounded-xl border border-[#dce9ff] shadow-2xs shrink-0 flex flex-col gap-2"
      role="search"
      aria-label="订单筛选与搜索"
      data-collapsed="false"
    >
      {/* 第一行：酒店、渠道、状态、类型（四列紧凑对齐） */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
        {/* 酒店 */}
        <div className="flex items-center gap-1.5 min-w-0">
          <label className="text-xs font-medium text-[#0b1c30] shrink-0">酒店：</label>
          <div className="min-w-0 flex-1">
            <SearchableSelect
              value={unitId}
              onChange={(val) => onFilterChange({ unitId: val })}
              options={hotelOptions}
              placeholder="选择酒店"
              searchPlaceholder="搜索酒店..."
              clearable
              size="sm"
            />
          </div>
        </div>

        {/* 渠道 */}
        <div className="flex items-center gap-1.5 min-w-0">
          <label className="text-xs font-medium text-[#0b1c30] shrink-0">渠道：</label>
          <div className="min-w-0 flex-1">
            <SearchableSelect
              value={otaChannel}
              onChange={(val) => onFilterChange({ otaChannel: val })}
              options={channelOptions}
              placeholder="选择渠道"
              searchPlaceholder="搜索渠道..."
              clearable
              size="sm"
            />
          </div>
        </div>

        {/* 状态 */}
        <div className="flex items-center gap-1.5 min-w-0">
          <label className="text-xs font-medium text-[#0b1c30] shrink-0">状态：</label>
          <div className="min-w-0 flex-1">
            <SearchableSelect
              value={status}
              onChange={(val) => onFilterChange({ status: val })}
              options={ORDER_STATUS_OPTIONS}
              placeholder="选择状态"
              searchPlaceholder="搜索状态..."
              clearable
              size="sm"
            />
          </div>
        </div>

        {/* 类型 */}
        <div className="flex items-center gap-1.5 min-w-0">
          <label className="text-xs font-medium text-[#0b1c30] shrink-0">类型：</label>
          <div className="min-w-0 flex-1">
            <SearchableSelect
              value={orderType}
              onChange={(val) => onFilterChange({ orderType: val })}
              options={ORDER_TYPE_OPTIONS}
              placeholder="选择类型"
              searchPlaceholder="搜索类型..."
              clearable
              size="sm"
            />
          </div>
        </div>
      </div>

      {/* 第二行：OTA订单号、客人姓名、搬单日期起止 + 查询 + 重置 + 收起 */}
      <div className="flex items-center gap-x-3 gap-y-2 flex-wrap">
        {/* OTA订单号 */}
        <div className="flex items-center gap-1.5 min-w-[185px] flex-1 max-w-[240px]">
          <label htmlFor="filter-ota-order-id" className="text-xs font-medium text-[#0b1c30] shrink-0">
            OTA订单号：
          </label>
          <div className="relative flex-1 min-w-0">
            <input
              id="filter-ota-order-id"
              type="text"
              value={otaOrderId}
              onChange={(e) => onFilterChange({ otaOrderId: e.target.value })}
              onKeyDown={handleKeyDown}
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="输入订单号"
              className="w-full h-8.5 pl-2.5 pr-7 bg-white border border-[#dce9ff] focus:border-[#004ac6] focus:ring-1 focus:ring-[#004ac6] rounded-lg text-xs font-mono text-[#0b1c30] placeholder-[#a0aec0] outline-hidden transition-colors"
            />
            {otaOrderId && (
              <button
                type="button"
                onClick={() => onFilterChange({ otaOrderId: '' })}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[#94a3b8] hover:text-[#0b1c30] p-0.5 cursor-pointer"
                title="清空订单号"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* 客人姓名 */}
        <div className="flex items-center gap-1.5 min-w-[155px] flex-1 max-w-[200px]">
          <label htmlFor="filter-contact-name" className="text-xs font-medium text-[#0b1c30] shrink-0">
            客人姓名：
          </label>
          <div className="relative flex-1 min-w-0">
            <input
              id="filter-contact-name"
              type="text"
              value={contactName}
              onChange={(e) => onFilterChange({ contactName: e.target.value })}
              onKeyDown={handleKeyDown}
              placeholder="输入姓名"
              className="w-full h-8.5 pl-2.5 pr-7 bg-white border border-[#dce9ff] focus:border-[#004ac6] focus:ring-1 focus:ring-[#004ac6] rounded-lg text-xs text-[#0b1c30] placeholder-[#a0aec0] outline-hidden transition-colors"
            />
            {contactName && (
              <button
                type="button"
                onClick={() => onFilterChange({ contactName: '' })}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[#94a3b8] hover:text-[#0b1c30] p-0.5 cursor-pointer"
                title="清空客人姓名"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* 搬单日期 */}
        <div className="flex items-center gap-1.5 shrink-0">
          <label htmlFor="filter-created-start" className="text-xs font-medium text-[#0b1c30] shrink-0">
            搬单日期：
          </label>
          <div className="flex items-center gap-1 bg-white border border-[#dce9ff] focus-within:border-[#004ac6] focus-within:ring-1 focus-within:ring-[#004ac6] rounded-lg px-2 h-8.5 transition-colors">
            <input
              id="filter-created-start"
              type="date"
              value={createdStart}
              onChange={(e) => onFilterChange({ createdStart: e.target.value })}
              onKeyDown={handleKeyDown}
              aria-label="搬单开始日期"
              placeholder="Start date"
              className="bg-transparent text-xs font-mono text-[#0b1c30] outline-hidden cursor-pointer w-[106px]"
            />
            <ArrowRight className="w-3 h-3 text-[#94a3b8] shrink-0" />
            <input
              id="filter-created-end"
              type="date"
              value={createdEnd}
              onChange={(e) => onFilterChange({ createdEnd: e.target.value })}
              onKeyDown={handleKeyDown}
              aria-label="搬单结束日期"
              placeholder="End date"
              className="bg-transparent text-xs font-mono text-[#0b1c30] outline-hidden cursor-pointer w-[106px]"
            />
          </div>
        </div>

        {/* 操作组：查询、重置、收起 */}
        <div className="flex items-center gap-2 shrink-0 ml-auto">
          <button
            type="button"
            onClick={onSearch}
            disabled={loading}
            className="h-8.5 px-3.5 bg-[#004ac6] hover:bg-[#003da6] active:bg-[#002f80] text-white rounded-lg text-xs font-semibold shadow-2xs transition-colors cursor-pointer select-none shrink-0 inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <Search className="w-3.5 h-3.5" />
            <span>{loading ? '查询中...' : '查询'}</span>
          </button>

          <button
            type="button"
            onClick={onReset}
            disabled={loading}
            className="h-8.5 px-3 bg-white hover:bg-[#eff4ff] text-[#434655] hover:text-[#0b1c30] border border-[#dce9ff] rounded-lg text-xs font-medium transition-colors cursor-pointer select-none shrink-0 inline-flex items-center gap-1 shadow-2xs disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>重置</span>
          </button>

          <button
            type="button"
            onClick={() => setCollapsed(true)}
            aria-expanded="true"
            title="收起筛选栏"
            className="h-8.5 px-2.5 bg-white hover:bg-[#f1f5f9] text-[#737686] hover:text-[#0b1c30] border border-[#e2e8f0] rounded-lg text-xs font-medium transition-colors cursor-pointer select-none shrink-0 inline-flex items-center gap-1"
          >
            <span>收起</span>
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
