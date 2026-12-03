import { describe, it, expect } from 'vitest';
import {
  MainProcessLogFile,
  buildMainLogBanner,
} from '../../electron/mainProcessLogFile';
import type { SystemLogEntry } from '../../src/types';

/** 内存文件系统：记录每次 append / rename / unlink，供断言落盘内容与轮转行为 */
function createMemoryFs() {
  const files = new Map<string, string>();
  const appended: Array<{ path: string; chunk: string }> = [];
  const renamed: Array<{ from: string; to: string }> = [];
  const unlinked: string[] = [];
  const mkdirs: string[] = [];

  return {
    files,
    appended,
    renamed,
    unlinked,
    mkdirs,
    appendImpl: (filePath: string, chunk: string) => {
      appended.push({ path: filePath, chunk });
      files.set(filePath, (files.get(filePath) ?? '') + chunk);
    },
    sizeImpl: (filePath: string) => (files.has(filePath) ? files.get(filePath)!.length : null),
    renameImpl: (from: string, to: string) => {
      renamed.push({ from, to });
      files.set(to, files.get(from) ?? '');
      files.delete(from);
    },
    unlinkImpl: (filePath: string) => {
      unlinked.push(filePath);
      files.delete(filePath);
    },
    mkdirImpl: (dir: string) => {
      mkdirs.push(dir);
    },
  };
}

function createEntry(overrides: Partial<SystemLogEntry> = {}): SystemLogEntry {
  return {
    id: 'log-1',
    timestamp: '2026-12-01 10:00:00.000',
    createdAt: 1764564000000,
    level: 'INFO',
    message: '主进程日志',
    ...overrides,
  };
}

describe('MainProcessLogFile', () => {
  it('initialize 创建目录并写入会话横幅', () => {
    const mem = createMemoryFs();
    const logFile = new MainProcessLogFile({ logDir: '/tmp/sl-logs', ...mem });
    logFile.initialize('# banner');
    expect(mem.mkdirs).toEqual(['/tmp/sl-logs']);
    expect(mem.files.get('/tmp/sl-logs/main.log')).toBe('# banner\n');
  });

  it('write 以导出格式追加一行，含 event 与 meta（与上传日志同口径）', () => {
    const mem = createMemoryFs();
    const logFile = new MainProcessLogFile({ logDir: '/tmp/sl-logs', ...mem });
    logFile.write(
      createEntry({
        event: 'AGENT_MODEL_COMPLETED',
        meta: { agent: { traceId: 't1', runId: 'r1', sequence: 2 } },
      })
    );
    const content = mem.files.get('/tmp/sl-logs/main.log') ?? '';
    expect(content).toContain('[AGENT_MODEL_COMPLETED]');
    expect(content).toContain('"traceId":"t1"');
    expect(content.endsWith('\n')).toBe(true);
  });

  it('文件超过阈值时轮转为 .1：先删旧 .1 再 rename（Windows 兼容）', () => {
    const mem = createMemoryFs();
    const logFile = new MainProcessLogFile({ logDir: '/tmp/sl-logs', maxBytes: 100, ...mem });
    // 预置一个已存在的 .1，验证先 unlink 再 rename 的顺序
    mem.files.set('/tmp/sl-logs/main.log.1', 'OLD');
    mem.files.set('/tmp/sl-logs/main.log', 'x'.repeat(150));

    logFile.write(createEntry({ message: '触发轮转' }));

    expect(mem.unlinked).toEqual(['/tmp/sl-logs/main.log.1']);
    expect(mem.renamed).toEqual([{ from: '/tmp/sl-logs/main.log', to: '/tmp/sl-logs/main.log.1' }]);
    expect(mem.files.get('/tmp/sl-logs/main.log.1')).toBe('x'.repeat(150));
    expect(mem.files.get('/tmp/sl-logs/main.log')).toContain('触发轮转');
  });

  it('写失败不抛错，累计失败次数并保留最后错误', () => {
    const logFile = new MainProcessLogFile({
      logDir: '/tmp/sl-logs',
      appendImpl: () => {
        throw new Error('EACCES: permission denied');
      },
    });
    expect(() => logFile.write(createEntry())).not.toThrow();
    expect(() => logFile.write(createEntry())).not.toThrow();
    expect(logFile.getWriteFailureCount()).toBe(2);
    expect(logFile.getLastWriteError()).toBe('EACCES: permission denied');
  });

  it('格式化失败（meta 含 BigInt / 循环引用）同样只计数不抛错，且不触发 append', () => {
    const fs = createMemoryFs();
    const logFile = new MainProcessLogFile({ logDir: '/tmp/sl-logs', ...fs });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => logFile.write(createEntry({ meta: { agent: circular } }))).not.toThrow();
    expect(() => logFile.write(createEntry({ meta: { big: BigInt(1) } }))).not.toThrow();
    expect(logFile.getWriteFailureCount()).toBe(2);
    expect(fs.appended).toHaveLength(0);
    // 下一条正常日志不受影响
    logFile.write(createEntry());
    expect(fs.appended).toHaveLength(1);
  });

  it('空目录名直接拒绝构造', () => {
    expect(() => new MainProcessLogFile({ logDir: '   ' })).toThrow('缺少日志目录');
  });
});

describe('buildMainLogBanner', () => {
  it('包含版本 / 平台 / 启动模式与时间，且以注释符开头', () => {
    const banner = buildMainLogBanner({ version: '2.1.6', platform: 'win32', startupMode: 'built' });
    expect(banner.startsWith('# ===== Smart Link main process started')).toBe(true);
    expect(banner).toContain('version=2.1.6');
    expect(banner).toContain('platform=win32');
    expect(banner).toContain('startupMode=built');
    expect(banner).toMatch(/at=\d{4}-\d{2}-\d{2}T/);
  });
});
