import React from 'react';
import type { ToolkitOrderStatistics, GuardianStats } from '../../types';

interface OrderStatsCardsProps {
  statistics?: ToolkitOrderStatistics;
  stats?: GuardianStats;
  loading?: boolean;
  /** 滚动时收起为单行紧凑统计条 */
  compact?: boolean;
}

interface StatMetricItem {
  key: string;
  label: string;
  value: number;
  cardClass: string;
  pillClass: string;
  valueClass: string;
  labelClass: string;
}

export const OrderStatsCards: React.FC<OrderStatsCardsProps> = ({
  statistics,
  stats,
  loading = false,
  compact = false,
}) => {
  const today = statistics?.today ?? stats?.todayImported ?? 0;
  const pending = statistics?.pending ?? stats?.pendingConfirm ?? 0;
  const success = statistics?.success ?? stats?.imported ?? 0;
  const failed = statistics?.failed ?? stats?.failed ?? 0;

  const metrics: readonly StatMetricItem[] = [
    {
      key: 'today',
      label: '今日导入',
      value: today,
      cardClass: 'bg-white border-[#dce9ff]',
      pillClass: 'bg-[#f8f9ff] border-[#dce9ff]',
      valueClass: 'text-[#0b1c30]',
      labelClass: 'text-[#737686]',
    },
    {
      key: 'pending',
      label: '待确认',
      value: pending,
      cardClass: 'bg-amber-50/70 border-amber-200',
      pillClass: 'bg-amber-50/80 border-amber-200',
      valueClass: 'text-amber-800',
      labelClass: 'text-amber-700',
    },
    {
      key: 'success',
      label: '已导入',
      value: success,
      cardClass: 'bg-emerald-50/70 border-emerald-200',
      pillClass: 'bg-emerald-50/80 border-emerald-200',
      valueClass: 'text-emerald-700',
      labelClass: 'text-emerald-600',
    },
    {
      key: 'failed',
      label: '失败',
      value: failed,
      cardClass: 'bg-rose-50/70 border-rose-200',
      pillClass: 'bg-rose-50/80 border-rose-200',
      valueClass: 'text-rose-700',
      labelClass: 'text-rose-600',
    },
  ];

  if (compact) {
    return (
      <div
        className="bg-white/95 backdrop-blur-xs rounded-xl px-3 py-1.5 border border-[#dce9ff] shadow-xs shrink-0 flex items-center gap-2 transition-all duration-200 motion-reduce:transition-none"
        role="region"
        aria-label="订单指标统计"
        data-compact="true"
      >
        {metrics.map((item) => (
          <div
            key={item.key}
            className={`flex-1 min-w-0 rounded-lg border px-2.5 py-1 flex items-center justify-between gap-2 ${item.pillClass}`}
          >
            <span className={`text-xs font-medium whitespace-nowrap ${item.labelClass}`}>
              {item.label}
            </span>
            <span
              className={`text-sm font-mono font-bold leading-none ${item.valueClass} ${
                loading ? 'animate-pulse opacity-50' : ''
              }`}
            >
              {item.value}
            </span>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div
      className="grid grid-cols-2 sm:grid-cols-4 gap-3 shrink-0 transition-all duration-200 motion-reduce:transition-none"
      role="region"
      aria-label="订单指标统计"
      data-compact="false"
    >
      {metrics.map((item) => (
        <div
          key={item.key}
          className={`rounded-xl px-3.5 py-2 flex flex-col justify-between h-[58px] border shadow-2xs ${item.cardClass}`}
        >
          <span
            className={`text-xl font-mono font-bold leading-none ${item.valueClass} ${
              loading ? 'animate-pulse opacity-50' : ''
            }`}
          >
            {item.value}
          </span>
          <span className={`text-xs font-medium ${item.labelClass}`}>{item.label}</span>
        </div>
      ))}
    </div>
  );
};
