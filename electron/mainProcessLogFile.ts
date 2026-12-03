/**
 * 主进程日志文件落盘（IndexedDB 之外的独立兜底）。
 *
 * 为什么要存在：打包版主进程的 tslog 输出到 stdout，Windows 下无人接收；主进程日志唯一的
 * 持久化通道是 IPC -> 渲染进程 IndexedDB。渲染进程未就绪、崩溃或窗口关闭时，主进程日志只有
 * 50 条普通日志缓冲，超了就丢。客户机测试大模型能力时，Agent 配置加载、模型调用失败等
 * 关键信息全部由主进程产生，必须有一条不依赖渲染进程的落盘路径。
 *
 * 设计约束：
 * - 纯 Node 实现，不依赖 Electron API（路径由调用方传入），便于 100% 真实逻辑单测；
 * - 追加写 + 按大小滚动：单文件超过 maxBytes 时轮转为 .1（只保留一代，控制客户机磁盘占用）；
 * - 写失败只计数不抛错：日志落盘绝不能拖垮主进程；调用方通过 getWriteFailureCount 感知；
 * - 行格式复用 formatLogsForExport，与上传日志同口径（含 event 与 meta）。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { SystemLogEntry } from '../src/types';
import { formatLogsForExport } from '../src/utils/logExport';

/** 单文件滚动阈值；默认 20 MB，约相当于数万条含 Agent payload 的日志 */
export const DEFAULT_MAIN_LOG_MAX_BYTES = 20 * 1024 * 1024;

export interface MainProcessLogFileOptions {
  /** 日志目录（不存在时自动创建） */
  logDir: string;
  /** 文件名，默认 main.log */
  fileName?: string;
  /** 单文件滚动阈值（字节） */
  maxBytes?: number;
  /** 测试注入：追加写实现 */
  appendImpl?: (filePath: string, chunk: string) => void;
  /** 测试注入：文件大小查询实现（文件不存在返回 null） */
  sizeImpl?: (filePath: string) => number | null;
  /** 测试注入：重命名实现 */
  renameImpl?: (from: string, to: string) => void;
  /** 测试注入：删除实现 */
  unlinkImpl?: (filePath: string) => void;
  /** 测试注入：目录创建实现 */
  mkdirImpl?: (dir: string) => void;
}

export class MainProcessLogFile {
  private readonly logDir: string;
  private readonly fileName: string;
  private readonly maxBytes: number;
  private readonly appendImpl: (filePath: string, chunk: string) => void;
  private readonly sizeImpl: (filePath: string) => number | null;
  private readonly renameImpl: (from: string, to: string) => void;
  private readonly unlinkImpl: (filePath: string) => void;
  private readonly mkdirImpl: (dir: string) => void;
  private readonly rotationSuffix = '.1';
  private writeFailureCount = 0;
  private lastWriteError: string | null = null;

  constructor(options: MainProcessLogFileOptions) {
    if (!options.logDir.trim()) {
      throw new Error('主进程日志文件缺少日志目录');
    }
    this.logDir = options.logDir;
    this.fileName = options.fileName ?? 'main.log';
    this.maxBytes = options.maxBytes ?? DEFAULT_MAIN_LOG_MAX_BYTES;
    this.appendImpl = options.appendImpl ?? ((filePath, chunk) => fs.appendFileSync(filePath, chunk, 'utf8'));
    this.sizeImpl = options.sizeImpl ?? ((filePath) => {
      try {
        return fs.statSync(filePath).size;
      } catch {
        return null;
      }
    });
    this.renameImpl = options.renameImpl ?? ((from, to) => fs.renameSync(from, to));
    this.unlinkImpl = options.unlinkImpl ?? ((filePath) => {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // 不存在属正常情况
      }
    });
    this.mkdirImpl = options.mkdirImpl ?? ((dir) => fs.mkdirSync(dir, { recursive: true }));
  }

  get filePath(): string {
    return path.join(this.logDir, this.fileName);
  }

  get rotatedFilePath(): string {
    return `${this.filePath}${this.rotationSuffix}`;
  }

  /** 写失败累计次数；主进程可通过该值感知磁盘/权限问题而不被打断 */
  getWriteFailureCount(): number {
    return this.writeFailureCount;
  }

  getLastWriteError(): string | null {
    return this.lastWriteError;
  }

  /** 创建目录并写入会话横幅；失败不抛错（后续 write 仍会尝试） */
  initialize(banner?: string): void {
    try {
      this.mkdirImpl(this.logDir);
      if (banner) {
        this.appendImpl(this.filePath, `${banner}\n`);
      }
    } catch (error) {
      this.recordFailure(error);
    }
  }

  /** 供 logger.subscribe 使用：格式化并追加一条日志 */
  write(entry: SystemLogEntry): void {
    try {
      // 格式化也在 try 内：meta 含循环引用 / BigInt 时 JSON.stringify 会抛错，同样只计数不抛出
      const line = `${formatLogsForExport([entry])}\n`;
      this.rotateIfNeeded();
      this.appendImpl(this.filePath, line);
    } catch (error) {
      this.recordFailure(error);
    }
  }

  private rotateIfNeeded(): void {
    const size = this.sizeImpl(this.filePath);
    if (size === null || size < this.maxBytes) return;
    // 只保留一代：Windows 下 rename 到已存在目标会失败，先删旧 .1 再轮转
    this.unlinkImpl(this.rotatedFilePath);
    this.renameImpl(this.filePath, this.rotatedFilePath);
  }

  private recordFailure(error: unknown): void {
    this.writeFailureCount += 1;
    this.lastWriteError = error instanceof Error ? error.message : String(error);
  }
}

/**
 * 启动横幅：标识一次新的应用会话，便于在合并查看多日日志时快速定位本次启动。
 * 不含任何敏感信息（版本号 / 平台 / 启动模式 / 时间）。
 */
export function buildMainLogBanner(input: { version: string; platform: string; startupMode: string }): string {
  const startedAt = new Date().toISOString();
  return `# ===== Smart Link main process started | version=${input.version} | platform=${input.platform} | startupMode=${input.startupMode} | at=${startedAt} =====`;
}
