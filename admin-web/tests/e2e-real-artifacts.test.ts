/**
 * 端到端：用仓库里真实的打包产物（release/desktop/latest.yml）与桌面端真实导出格式做一次完整链路校验。
 * 产物不存在时跳过（CI 无打包产物）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { resolveReleaseManifest, type ReleaseFile } from '@admin/services/releaseUpload';
import { formatLogsForExport } from '@/src/utils/logExport';
import { parseLogFileText } from '@admin/lib/logParser';
import { summarizeAgentStats, aggregateAgentRuns } from '@admin/lib/agentStats';
import { buildModelRequestTrace } from '@/src/agent/agentModelTrace';

const repoRoot = path.resolve(__dirname, '..', '..');
const releaseDir = path.join(repoRoot, 'release', 'desktop');
const hasArtifacts = fs.existsSync(path.join(releaseDir, 'latest.yml'));

describe.skipIf(!hasArtifacts)('真实打包产物', () => {
  it('release/desktop 三件套可被解析为发布清单', async () => {
    const names = ['latest.yml', 'Smart Link Auto-Setup-2.1.7-x64.exe', 'Smart Link Auto-Setup-2.1.7-x64.exe.blockmap'];
    const files: ReleaseFile[] = names.map((name) => ({
      name,
      size: fs.statSync(path.join(releaseDir, name)).size,
      read: async () => {
        const buf = fs.readFileSync(path.join(releaseDir, name));
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
    }));
    const { manifest } = await resolveReleaseManifest(files);
    expect(manifest.version).toBe('2.1.7');
    expect(manifest.installerFileName).toBe('Smart Link Auto-Setup-2.1.7-x64.exe');
  });
});

describe('真实导出格式 → 解析 → 统计 全链路', () => {
  it('桌面端 formatLogsForExport 的 Agent 事件可被完整还原并统计', () => {
    const meta = (seq: number, kind: string, phase: string, payload: Record<string, unknown>) => ({
      agent: {
        schemaVersion: 1, traceId: 'incident-AG-20261201-abc', runId: 'diag-AG-20261201-abc',
        spanId: `diag-AG-20261201-abc-s${seq}`, sequence: seq, kind, phase,
        occurredAt: `2026-12-01T06:35:${String(seq).padStart(2, '0')}.000Z`,
        summary: `${kind}.${phase}`, requiresCommitAck: true, payload,
      },
    });
    const mk = (id: string, seq: number, event: string, kind: string, phase: string, payload: Record<string, unknown>, level: 'INFO' | 'WARN' | 'ERROR' = 'INFO') => ({
      id, timestamp: `2026-12-01 14:35:${String(seq).padStart(2, '0')}.000`, createdAt: 0, level, event, message: `${kind}.${phase}`,
      meta: meta(seq, kind, phase, payload),
    });
    const entries = [
      mk('l1', 1, 'AGENT_RUN_STARTED', 'run', 'started', { incidentId: 'AG-20261201-abc', errorCode: 'RISK_VERIFICATION_REQUIRED' }),
      mk('l2', 2, 'AGENT_SNAPSHOT_COMPLETED', 'snapshot', 'completed', { dialogCount: 0 }),
      mk('l3', 3, 'AGENT_MODEL_STARTED', 'model', 'started', {
        promptVersion: 'exception-diagnosis-v1',
        // 用桌面端真实的请求证据构造器：脱敏在写日志时由它完成
        request: buildModelRequestTrace({ model: 'qwen3.8-flash', timeoutMs: 30000, messages: [
          { role: 'system', content: '你是 OTA 订单搬运系统的异常诊断助手…' },
          { role: 'user', content: JSON.stringify({ incident: { orderNo: 'MT-123', phone: '13812345678' } }) },
        ] }),
      }),
      mk('l4', 4, 'AGENT_MODEL_COMPLETED', 'model', 'completed', {
        response: { model: 'qwen3.8-flash', durationMs: 1832, usage: { promptTokens: 1420, completionTokens: 210 }, content: JSON.stringify({ category: 'risk_verification', severity: 'high', confidence: 'high', summary: '页面出现滑块验证', manualAction: '请人工完成验证', facts: ['错误码：RISK_VERIFICATION_REQUIRED'] }) },
      }),
      mk('l5', 5, 'AGENT_DECISION_COMPLETED', 'decision', 'completed', { severity: 'high', confidence: 'high', analysisUnavailable: false, manualAction: '请人工完成验证', facts: [] }),
      mk('l6', 6, 'AGENT_RUN_COMPLETED', 'run', 'completed', { category: 'risk_verification', notifyStatus: 'accepted' }),
    ];
    // decision 的 category 在 outcomeCode；补上
    (entries[4].meta!.agent as Record<string, unknown>).outcomeCode = 'risk_verification';
    (entries[5].meta!.agent as Record<string, unknown>).outcomeCode = 'notified';

    const text = '# ===== Smart Link main process started =====\n' + formatLogsForExport(entries);
    const file = parseLogFileText(text, 'main.log');

    expect(file.unparsed).toEqual([]);
    expect(file.agentEventCount).toBe(6);
    const s = summarizeAgentStats([file]);
    expect(s.runCount).toBe(1);
    expect(s.modelCalls).toEqual({ total: 1, completed: 1, failed: 0, contractViolations: 0, incomplete: 0 });
    expect(s.usage.promptTokens).toBe(1420);
    expect(s.durationMs.p50).toBe(1832);
    expect(s.diagnosisCategories).toEqual({ risk_verification: 1 });
    const run = aggregateAgentRuns([file])[0];
    expect(run.decision?.category).toBe('risk_verification');
    expect(run.modelCalls[0].request?.messages?.[1].content).toContain('138****5678');
  });
});
