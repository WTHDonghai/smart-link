/**
 * 日志分析页：拖入客户机回收的 .log 文件，浏览器内解析与 Agent 调用统计。
 * 不上传任何数据；多文件可一起拖入（多台机器 / 多天）。
 */

import { useCallback, useMemo, useState } from 'react';
import { parseLogFileText, type ParsedLogFile } from '@admin/lib/logParser';
import { aggregateAgentRuns, summarizeAgentStats, type AgentRun } from '@admin/lib/agentStats';
import { Badge, Button, Card, EmptyState, Pre, StatTile } from '@admin/components/ui';

type Tab = 'overview' | 'runs' | 'raw';

function formatBytes(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`;
}

export function LogAnalysisPage() {
  const [files, setFiles] = useState<ParsedLogFile[]>([]);
  const [tab, setTab] = useState<Tab>('overview');
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [rawFilter, setRawFilter] = useState('');
  const [levelFilter, setLevelFilter] = useState<'ALL' | 'ERROR' | 'WARN' | 'AGENT'>('ALL');
  const [dragOver, setDragOver] = useState(false);

  const ingest = useCallback(async (list: FileList | File[]) => {
    const incoming = Array.from(list).filter((f) => /\.(log|txt)$/i.test(f.name) || f.type.startsWith('text/'));
    const parsed = await Promise.all(
      incoming.map(async (file) => {
        const text = await file.text();
        return parseLogFileText(text, file.name);
      })
    );
    setFiles((prev) => {
      // 同名文件覆盖（重新拖入同一文件视为刷新）
      const byName = new Map(prev.map((f) => [f.fileName, f] as const));
      for (const f of parsed) byName.set(f.fileName, f);
      return [...byName.values()];
    });
  }, []);

  const runs = useMemo(() => aggregateAgentRuns(files), [files]);
  const summary = useMemo(() => summarizeAgentStats(files), [files]);
  const selectedRun = useMemo(() => runs.find((r) => r.runId === selectedRunId) ?? null, [runs, selectedRunId]);

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      setDragOver(false);
      if (event.dataTransfer.files.length > 0) void ingest(event.dataTransfer.files);
    },
    [ingest]
  );

  const totalLines = useMemo(() => files.reduce((s, f) => s + f.lines.length, 0), [files]);
  const totalUnparsed = useMemo(() => files.reduce((s, f) => s + f.unparsed.length, 0), [files]);

  const filteredLines = useMemo(() => {
    const all = files.flatMap((f) => f.lines.map((l) => ({ file: f.fileName, ...l })));
    const needle = rawFilter.trim().toLowerCase();
    return all.filter((l) => {
      if (levelFilter === 'ERROR' && l.entry.level !== 'ERROR') return false;
      if (levelFilter === 'WARN' && l.entry.level !== 'WARN') return false;
      if (levelFilter === 'AGENT' && !l.agent) return false;
      if (needle && !`${l.entry.message} ${l.entry.details ?? ''} ${l.entry.event ?? ''} ${l.entry.orderNo ?? ''} ${l.entry.taskId ?? ''}`.toLowerCase().includes(needle)) return false;
      return true;
    }).slice(0, 2000);
  }, [files, rawFilter, levelFilter]);

  return (
    <div className="space-y-6">
      <div
        className={`rounded-lg border-2 border-dashed p-8 text-center transition-colors ${
          dragOver ? 'border-brand-500 bg-brand-50' : 'border-neutral-300 bg-white'
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
      >
        <p className="text-sm font-medium text-neutral-700">把客户机回收的日志文件拖到这里</p>
        <p className="mt-1 text-xs text-neutral-500">
          支持系统日志页「导出」的文件，以及 <code>{'%APPDATA%\\Smart Link Auto\\logs\\main.log'}</code>；可一次拖多个。文件只在本地浏览器解析，不会上传。
        </p>
        <label className="mt-4 inline-block">
          <input type="file" multiple accept=".log,.txt,text/plain" className="hidden" onChange={(e) => e.target.files && void ingest(e.target.files)} />
          <span className="inline-flex h-9 cursor-pointer items-center rounded-md border border-neutral-300 bg-white px-4 text-sm font-medium text-neutral-900 hover:border-neutral-400">
            选择文件
          </span>
        </label>
        {files.length > 0 && (
          <Button variant="tertiary" size="sm" className="ml-2" onClick={() => { setFiles([]); setSelectedRunId(null); }}>
            清空全部
          </Button>
        )}
      </div>

      {files.length === 0 ? (
        <EmptyState
          title="还没有日志"
          hint="客户机测试后，从系统日志页导出日志，或直接拷贝 logs/main.log，拖入此处即可查看 Agent 调用情况。"
        />
      ) : (
        <>
          <Card title={`已载入 ${files.length} 个文件`}>
            <ul className="space-y-1 text-sm">
              {files.map((f) => (
                <li key={f.fileName} className="flex items-center gap-3">
                  <code className="font-mono text-neutral-800">{f.fileName}</code>
                  <Badge tone="neutral">{f.lines.length} 行</Badge>
                  <Badge tone={f.agentEventCount > 0 ? 'info' : 'neutral'}>{f.agentEventCount} 个 Agent 事件</Badge>
                  {f.unparsed.length > 0 && <Badge tone="warning">{f.unparsed.length} 行无法解析</Badge>}
                </li>
              ))}
            </ul>
            {totalUnparsed > 0 && (
              <details className="mt-3">
                <summary className="cursor-pointer text-xs text-amber-700">查看 {totalUnparsed} 行无法解析的内容</summary>
                <Pre className="mt-2">{files.flatMap((f) => f.unparsed).slice(0, 200).join('\n')}</Pre>
              </details>
            )}
          </Card>

          <nav className="flex gap-1 rounded-md border border-neutral-200 bg-white p-1">
            {(
              [
                ['overview', '概览'],
                ['runs', `Agent Run（${runs.length}）`],
                ['raw', `原始日志（${totalLines}）`],
              ] as Array<[Tab, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`rounded px-4 py-1.5 text-sm font-medium ${
                  tab === key ? 'bg-brand-50 text-brand-700' : 'text-neutral-600 hover:bg-neutral-100'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          {tab === 'overview' && <Overview summary={summary} />}
          {tab === 'runs' && (
            <RunsTab runs={runs} selected={selectedRun} onSelect={setSelectedRunId} />
          )}
          {tab === 'raw' && (
            <RawTab lines={filteredLines} filter={rawFilter} onFilter={setRawFilter} level={levelFilter} onLevel={setLevelFilter} />
          )}
        </>
      )}
    </div>
  );
}

function Overview({ summary }: { summary: ReturnType<typeof summarizeAgentStats> }) {
  const u = summary.usage;
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile label="Agent Run" value={summary.runCount} hint={`${summary.agentEventCount} 个事件`} />
        <StatTile
          label="模型调用"
          value={summary.modelCalls.total}
          hint={`成功 ${summary.modelCalls.completed} · 失败 ${summary.modelCalls.failed}${summary.modelCalls.incomplete ? ` · 未完成 ${summary.modelCalls.incomplete}` : ''}`}
          tone={summary.modelCalls.failed > 0 ? 'warning' : undefined}
        />
        <StatTile
          label="Prompt Tokens"
          value={u.promptTokens === null ? '—' : u.promptTokens.toLocaleString()}
          hint={u.coverage.total > 0 ? `${u.coverage.withUsage}/${u.coverage.total} 次调用返回 usage` : '无调用'}
        />
        <StatTile
          label="Completion Tokens"
          value={u.completionTokens === null ? '—' : u.completionTokens.toLocaleString()}
          hint="供应商未返回时显示 —"
        />
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <Card title="响应耗时">
          {summary.durationMs.count === 0 ? (
            <p className="text-sm text-neutral-500">没有成功的模型调用</p>
          ) : (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              <dt className="text-neutral-500">样本</dt><dd className="font-mono">{summary.durationMs.count}</dd>
              <dt className="text-neutral-500">最小</dt><dd className="font-mono">{formatDuration(summary.durationMs.min)}</dd>
              <dt className="text-neutral-500">P50</dt><dd className="font-mono">{formatDuration(summary.durationMs.p50)}</dd>
              <dt className="text-neutral-500">平均</dt><dd className="font-mono">{formatDuration(summary.durationMs.avg)}</dd>
              <dt className="text-neutral-500">P95</dt><dd className="font-mono">{formatDuration(summary.durationMs.p95)}</dd>
              <dt className="text-neutral-500">最大</dt><dd className="font-mono">{formatDuration(summary.durationMs.max)}</dd>
            </dl>
          )}
        </Card>

        <Card title="按提示词版本">
          {Object.keys(summary.byPromptVersion).length === 0 ? (
            <p className="text-sm text-neutral-500">无调用</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-neutral-500"><th className="py-1">版本</th><th className="py-1 text-right">调用</th><th className="py-1 text-right">失败</th></tr>
              </thead>
              <tbody>
                {Object.entries(summary.byPromptVersion).map(([v, c]) => (
                  <tr key={v} className="border-t border-neutral-100">
                    <td className="py-1 font-mono text-xs">{v}</td>
                    <td className="py-1 text-right font-mono">{c.calls}</td>
                    <td className="py-1 text-right font-mono">{c.failed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <Card title="失败按错误码">
          {Object.keys(summary.failuresByCode).length === 0 ? (
            <p className="text-sm text-neutral-500">没有失败</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {Object.entries(summary.failuresByCode)
                .sort((a, b) => b[1] - a[1])
                .map(([code, n]) => (
                  <li key={code} className="flex justify-between">
                    <code className="text-xs">{code}</code>
                    <span className="font-mono">{n}</span>
                  </li>
                ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Card title="诊断结论分布">
          {Object.keys(summary.diagnosisCategories).length === 0 ? (
            <p className="text-sm text-neutral-500">没有诊断 run</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {Object.entries(summary.diagnosisCategories)
                .sort((a, b) => b[1] - a[1])
                .map(([cat, n]) => (
                  <li key={cat} className="flex justify-between">
                    <code className="text-xs">{cat}</code>
                    <span className="font-mono">{n}</span>
                  </li>
                ))}
            </ul>
          )}
        </Card>
        <Card title="模型不可用 / 契约违规">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
            <dt className="text-neutral-500">analysisUnavailable</dt>
            <dd className="font-mono">{summary.analysisUnavailableCount}</dd>
            <dt className="text-neutral-500">契约违规</dt>
            <dd className="font-mono">{summary.modelCalls.contractViolations}</dd>
            <dt className="text-neutral-500">未完成（有 started 无终态）</dt>
            <dd className="font-mono">{summary.modelCalls.incomplete}</dd>
          </dl>
          {summary.analysisUnavailableCount > 0 && (
            <p className="mt-3 text-xs text-amber-700">这些诊断退回了确定性模板，不是模型结论；到「Agent Run」里看对应 run 的模型失败原因。</p>
          )}
        </Card>
      </div>
    </div>
  );
}

function RunsTab({ runs, selected, onSelect }: { runs: AgentRun[]; selected: AgentRun | null; onSelect: (id: string) => void }) {
  if (runs.length === 0) {
    return <EmptyState title="没有 Agent 事件" hint="日志里没有 meta.agent 事件。确认客户机用的是开启 Agent 功能的包（2.1.7+），且日志导出包含 meta 字段。" />;
  }
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
      <div className="lg:col-span-2">
        <Card title="Run 列表">
          <ul className="max-h-[36rem] divide-y divide-neutral-100 overflow-auto">
            {runs.map((run) => (
              <li key={run.runId}>
                <button
                  type="button"
                  onClick={() => onSelect(run.runId)}
                  className={`flex w-full flex-col gap-1 px-2 py-2 text-left hover:bg-neutral-50 ${selected?.runId === run.runId ? 'bg-brand-50' : ''}`}
                >
                  <div className="flex items-center gap-2">
                    <Badge tone={run.workflow === 'diagnosis' ? 'info' : run.workflow === 'mapping' ? 'success' : 'neutral'}>
                      {run.workflow === 'diagnosis' ? '异常诊断' : run.workflow === 'mapping' ? '产品映射' : run.workflow}
                    </Badge>
                    <Badge tone={run.outcome === 'completed' ? 'success' : run.outcome === 'failed' ? 'danger' : run.outcome === 'cancelled' ? 'warning' : 'neutral'}>
                      {run.outcome ?? '未结束'}
                    </Badge>
                    {run.decision?.analysisUnavailable && <Badge tone="warning">模板兜底</Badge>}
                  </div>
                  <span className="truncate font-mono text-xs text-neutral-500">{run.runId}</span>
                  <span className="text-xs text-neutral-500">
                    {run.startedAt.slice(11, 19)} · {run.modelCalls.length} 次模型调用
                    {run.decision?.category ? ` · ${run.decision.category}` : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      </div>
      <div className="lg:col-span-3">
        {selected ? <RunDetail run={selected} /> : <EmptyState title="选择左侧的 Run 查看详情" />}
      </div>
    </div>
  );
}

function RunDetail({ run }: { run: AgentRun }) {
  return (
    <div className="space-y-4">
      <Card
        title={<span className="font-mono text-sm">{run.runId}</span>}
        extra={<Badge tone="neutral">{run.workflow}</Badge>}
      >
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm md:grid-cols-4">
          <dt className="text-neutral-500">traceId</dt><dd className="col-span-3 truncate font-mono text-xs">{run.traceId}</dd>
          <dt className="text-neutral-500">开始</dt><dd className="font-mono text-xs">{run.startedAt}</dd>
          <dt className="text-neutral-500">结束</dt><dd className="font-mono text-xs">{run.endedAt}</dd>
          <dt className="text-neutral-500">终态</dt><dd>{run.outcome ?? '未结束'}{run.outcomeCode ? ` · ${run.outcomeCode}` : ''}</dd>
          <dt className="text-neutral-500">事件</dt><dd className="font-mono text-xs">{Object.values(run.kindCounts).reduce((s, n) => s + n, 0)}</dd>
        </dl>
        {run.decision && (
          <div className="mt-4 rounded-md border border-neutral-200 bg-neutral-50 p-3 text-sm">
            <p className="flex items-center gap-2">
              <Badge tone={run.decision.analysisUnavailable ? 'warning' : 'info'}>
                {run.decision.analysisUnavailable ? '模板兜底' : '模型结论'}
              </Badge>
              <Badge tone="neutral">{run.decision.category ?? '—'}</Badge>
              <Badge tone="neutral">severity {run.decision.severity ?? '—'}</Badge>
              <Badge tone="neutral">confidence {run.decision.confidence ?? '—'}</Badge>
            </p>
            <p className="mt-2 text-neutral-800">{run.decision.summary}</p>
            {run.decision.manualAction && <p className="mt-1 text-neutral-600">→ {run.decision.manualAction}</p>}
          </div>
        )}
      </Card>

      {run.modelCalls.length === 0 ? (
        <EmptyState title="该 Run 没有模型调用" />
      ) : (
        run.modelCalls.map((call) => (
          <Card
            key={`${call.runId}-${call.sequence}`}
            title={
              <span className="flex items-center gap-2 text-sm">
                <Badge tone={call.phase === 'completed' ? 'success' : call.phase === 'failed' ? 'danger' : 'warning'}>{call.phase}</Badge>
                {call.batchIndex !== undefined && <Badge tone="neutral">批次 {call.batchIndex}</Badge>}
                {call.request?.promptVersion && <Badge tone="info">{call.request.promptVersion}</Badge>}
                {call.response?.durationMs !== undefined && <span className="font-mono text-xs text-neutral-500">{formatDuration(call.response.durationMs)}</span>}
              </span>
            }
          >
            {call.error && (
              <p className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                <code>{call.error.code}</code>
                {call.error.httpStatus !== null && call.error.httpStatus !== undefined && <code className="ml-2">HTTP {call.error.httpStatus}</code>}
                <span className="ml-2">{call.error.message}</span>
              </p>
            )}
            {call.response?.usage && (
              <p className="mb-3 text-xs text-neutral-500">
                prompt <span className="font-mono">{call.response.usage.promptTokens ?? '—'}</span> · completion <span className="font-mono">{call.response.usage.completionTokens ?? '—'}</span>
                {call.response.model && <> · <code>{call.response.model}</code></>}
              </p>
            )}
            {call.request?.messages && (
              <details className="mb-2">
                <summary className="cursor-pointer text-sm text-neutral-700">发给模型的完整输入（{call.request.messages.length} 条消息）</summary>
                <div className="mt-2 space-y-2">
                  {call.request.messages.map((m, i) => (
                    <div key={`${m.role}-${i}`}>
                      <p className="text-xs font-medium text-neutral-500">{m.role}</p>
                      <Pre>{m.content}</Pre>
                    </div>
                  ))}
                </div>
              </details>
            )}
            {call.response?.content && (
              <details>
                <summary className="cursor-pointer text-sm text-neutral-700">模型原始回复</summary>
                <Pre className="mt-2">{call.response.content}</Pre>
              </details>
            )}
          </Card>
        ))
      )}
    </div>
  );
}

function RawTab({
  lines,
  filter,
  onFilter,
  level,
  onLevel,
}: {
  lines: Array<{ file: string; entry: import('@/src/types').SystemLogEntry; agent: import('@/src/types/agent').AgentTraceEventMeta | null }>;
  filter: string;
  onFilter: (v: string) => void;
  level: 'ALL' | 'ERROR' | 'WARN' | 'AGENT';
  onLevel: (v: 'ALL' | 'ERROR' | 'WARN' | 'AGENT') => void;
}) {
  return (
    <Card
      title="原始日志"
      extra={
        <div className="flex items-center gap-2">
          <select value={level} onChange={(e) => onLevel(e.target.value as typeof level)} className="h-8 rounded-md border border-neutral-300 bg-white px-2 text-sm">
            <option value="ALL">全部级别</option>
            <option value="ERROR">ERROR</option>
            <option value="WARN">WARN</option>
            <option value="AGENT">仅 Agent 事件</option>
          </select>
          <input value={filter} onChange={(e) => onFilter(e.target.value)} placeholder="搜索消息 / 订单号 / 任务 ID" className="h-8 w-64 rounded-md border border-neutral-300 px-2 text-sm" />
        </div>
      }
    >
      {lines.length === 0 ? (
        <EmptyState title="没有匹配的日志行" />
      ) : (
        <>
          <p className="mb-2 text-xs text-neutral-500">显示 {lines.length} 行（最多 2000）</p>
          <div className="max-h-[40rem] overflow-auto rounded-md border border-neutral-200">
            {lines.map((l) => {
              const tone = l.entry.level === 'ERROR' ? 'bg-red-50' : l.entry.level === 'WARN' ? 'bg-amber-50' : l.agent ? 'bg-brand-50' : '';
              return (
                <div key={l.entry.id} className={`border-b border-neutral-100 px-3 py-1.5 text-xs ${tone}`}>
                  <span className="font-mono text-neutral-400">{l.entry.timestamp}</span>{' '}
                  <span className={`font-semibold ${l.entry.level === 'ERROR' ? 'text-red-700' : l.entry.level === 'WARN' ? 'text-amber-700' : 'text-neutral-600'}`}>[{l.entry.level}]</span>{' '}
                  {l.entry.event && <code className="text-brand-700">[{l.entry.event}]</code>}{' '}
                  {l.agent && <code className="text-neutral-400">{l.agent.traceId}#{l.agent.sequence}</code>}{' '}
                  <span className="text-neutral-800">{l.entry.message}</span>
                  {l.entry.details && <span className="text-neutral-500"> | {l.entry.details}</span>}
                </div>
              );
            })}
          </div>
        </>
      )}
    </Card>
  );
}
