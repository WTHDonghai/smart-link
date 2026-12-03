/**
 * 日志行解析器：把 formatLogsForExport 的输出解析回结构化对象。
 *
 * 行格式（与 src/utils/logExport.ts 同源，标签段顺序固定、均可省略）：
 *   [timestamp] [level] [module] [event] [method] [url] [HTTP s] [stage] [msgType:x] [orderNo:x] [taskId:x]
 *     message | details | params: J | response: J | result: J | meta: J
 *
 * 标签段按导出顺序用状态机识别（而非按内容猜测）：event 之后是 method，再是 url，再是 HTTP 状态，
 * 再是 stage；msgType/orderNo/taskId 自带前缀可直接识别。
 * 解析失败不抛错：计入 unparsed 由 UI 呈现，不让整份文件作废。
 */

import { LOG_LEVELS, LOG_MODULES, TASK_ACTION_STAGES, type LogLevel, type LogModule, type SystemLogEntry } from '@/src/types';
import { readAgentTraceMeta, type AgentTraceEventMeta } from '@/src/types/agent';

/**
 * taskActionStage 的取值表由 src/types 单一来源提供。
 * stage 位于标签段末尾、判据最弱（任意小写词都像），而消息正文又常以 [xxx] 开头：
 * 只认已知集合，未知名一律视为消息起点，宁可少识别一个 stage 也不吞消息。
 */
function asLogLevel(value: string): LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value) ? (value as LogLevel) : 'INFO';
}

function asLogModule(value: string): LogModule | undefined {
  return (LOG_MODULES as readonly string[]).includes(value) ? (value as LogModule) : undefined;
}

export interface ParsedLogLine {
  entry: SystemLogEntry;
  /** meta.agent 通过契约校验时非空 */
  agent: AgentTraceEventMeta | null;
}

export interface ParsedLogFile {
  fileName: string;
  lines: ParsedLogLine[];
  /** 无法解析的行（空行与会话横幅不计） */
  unparsed: string[];
  /** 解析出的 Agent 事件数 */
  agentEventCount: number;
}

const LINE_PATTERN = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\] \[(\w+)\] \[([^\]]*)\] ?(.*)$/;

function parseTimestampToEpoch(timestamp: string): number {
  // 时间戳是本地时区字面量；各浏览器对 "YYYY-MM-DD HH:mm:ss.SSS" 的 Date 解析行为不一，显式拆解
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(timestamp);
  if (!match) return Number.NaN;
  const [, y, mo, d, h, mi, s, ms] = match;
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Number(ms)).getTime();
}

/** 标签段识别阶段：导出顺序固定，只允许向前推进 */
enum TagStage {
  Event = 0,
  Method,
  Url,
  HttpStatus,
  Stage,
  Done,
}

/**
 * 带键名的尾段：params / response / result / meta 的值必须是合法 JSON。
 * details 是尾段里唯一不带键的（直接 ` | ${details}` 跟在 message 后），单独处理。
 */
const KEYED_TAIL_KEYS = ['params', 'response', 'result', 'meta'] as const;
type KeyedTailKey = (typeof KEYED_TAIL_KEYS)[number];
/** 匹配 " | <knownKey>: " 作为带键尾段的起点（lookahead 不消费） */
const KEYED_TAIL_SPLIT_PATTERN = / \| (?=(?:params|response|result|meta): )/g;
/** HTTP 方法是封闭集合：用于把标签段里的 method 与 event 区分开 */
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function splitKeyedTail(tail: string): Array<{ key: KeyedTailKey; value: string }> {
  if (!tail) return [];
  const result: Array<{ key: KeyedTailKey; value: string }> = [];
  const parts = tail.split(KEYED_TAIL_SPLIT_PATTERN);
  // 值里的字符串字面量可能含 " | key: "，不能按候选切分点硬切：逐段累加直到 JSON 可解析，
  // 可解析即为一个完整的带键段；累加到末尾仍不可解析则整段放弃（与 isGenuineKeyedTailStart 同口径）
  let i = 0;
  while (i < parts.length) {
    const part = parts[i];
    const idx = part.indexOf(': ');
    const key = idx >= 0 ? (part.slice(0, idx) as KeyedTailKey) : null;
    if (!key || !KEYED_TAIL_KEYS.includes(key)) {
      i += 1;
      continue;
    }
    let value = part.slice(idx + 2);
    let j = i;
    while (j + 1 < parts.length && tryParseJson(value) === undefined) {
      j += 1;
      value = `${value} | ${parts[j]}`;
    }
    if (tryParseJson(value) !== undefined) {
      result.push({ key, value });
    }
    i = j + 1;
  }
  return result;
}

/**
 * 候选切分点是否成立：键名后必须紧跟一段合法 JSON（到下一个候选切分点或行尾）。
 * details 是自由文本，里面可能出现 " | response: xxx" 这种伪键名；真正的带键尾段值永远可解析，
 * 以此把伪切分点并回 details。
 *
 * 值本身是 JSON.stringify 产物，字符串字面量里可能含 " | key: " 这类文本（模型回复引用
 * markdown 表格 / 日志行很常见）；因此不能在下一个候选切分点硬切，而是逐段累加直到 JSON 可解析。
 */
function isGenuineKeyedTailStart(rest: string, start: number): boolean {
  // rest[start] 是空格，start+1 是 '|'
  const afterSeparator = rest.slice(start + 3);
  const colon = afterSeparator.indexOf(': ');
  if (colon < 0) return false;
  const key = afterSeparator.slice(0, colon);
  if (!(KEYED_TAIL_KEYS as readonly string[]).includes(key)) return false;
  const valueAndRest = afterSeparator.slice(colon + 2);
  // 逐段累加：首个候选段不是合法 JSON 时，并入下一个候选段重试（分隔符本身要补回）
  const segments = valueAndRest.split(KEYED_TAIL_SPLIT_PATTERN);
  let candidate = '';
  for (const segment of segments) {
    candidate = candidate ? `${candidate} | ${segment}` : segment;
    if (tryParseJson(candidate) !== undefined) return true;
  }
  return false;
}

/** 找到第一个「真正」的带键尾段起点索引（指向分隔符前的空格），找不到返回 -1 */
function findKeyedTailStart(rest: string): number {
  let searchFrom = 0;
  while (searchFrom < rest.length) {
    const relative = rest.slice(searchFrom).search(KEYED_TAIL_SPLIT_PATTERN);
    if (relative < 0) return -1;
    const absolute = searchFrom + relative;
    if (isGenuineKeyedTailStart(rest, absolute)) return absolute;
    searchFrom = absolute + 3;
  }
  return -1;
}

/**
 * 把 message|details|keyed-tail 整体拆开。
 * 导出顺序：`message | details | params: J | response: J | result: J | meta: J`，details 与各带键尾段均可省略。
 * details 是自由文本、无键名；以「第一个真正的 ` | <key>: <JSON>`」为界：
 * 界前按首个 ` | ` 拆成 message / details，界后按带键尾段解析。
 */
function splitMessageAndTail(
  rest: string
): { message: string; details?: string; keyed: Array<{ key: KeyedTailKey; value: string }> } {
  const keyedStart = findKeyedTailStart(rest);
  const head = keyedStart >= 0 ? rest.slice(0, keyedStart) : rest;
  const keyedTail = keyedStart >= 0 ? rest.slice(keyedStart) : '';

  const separator = head.indexOf(' | ');
  const message = (separator >= 0 ? head.slice(0, separator) : head).trimEnd();
  const details = separator >= 0 ? head.slice(separator + 3) : undefined;

  return { message, details: details || undefined, keyed: splitKeyedTail(keyedTail) };
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** 识别一个方括号标签；返回 true 表示已识别，false 表示不是标签（消息已开始） */
function applyTag(entry: SystemLogEntry, tag: string, stage: TagStage): { recognized: boolean; nextStage: TagStage } {
  // 自带前缀的三类可在任意位置出现
  if (tag.startsWith('msgType:')) {
    entry.msgType = tag.slice(8);
    return { recognized: true, nextStage: stage };
  }
  if (tag.startsWith('orderNo:')) {
    entry.orderNo = tag.slice(8);
    return { recognized: true, nextStage: stage };
  }
  if (tag.startsWith('taskId:')) {
    entry.taskId = tag.slice(7);
    return { recognized: true, nextStage: stage };
  }

  switch (stage) {
    case TagStage.Event:
      // event 省略时此位置可能是 method：HTTP 方法是封闭集合，优先识别，避免把 GET/POST 当成 event
      if (HTTP_METHODS.has(tag)) {
        entry.apiMethod = tag;
        return { recognized: true, nextStage: TagStage.Url };
      }
      if (/^[A-Za-z][A-Za-z0-9_]*$/.test(tag)) {
        entry.event = tag;
        return { recognized: true, nextStage: TagStage.Method };
      }
      // 既不是 event 也不是 method：可能是 url / HTTP / stage，退回不消费由下一阶段判断
      return { recognized: false, nextStage: TagStage.Url };
    case TagStage.Method:
      if (HTTP_METHODS.has(tag)) {
        entry.apiMethod = tag;
        return { recognized: true, nextStage: TagStage.Url };
      }
      return { recognized: false, nextStage: TagStage.Url };
    case TagStage.Url:
      if (tag.includes('/')) {
        entry.apiUrl = tag;
        return { recognized: true, nextStage: TagStage.HttpStatus };
      }
      return { recognized: false, nextStage: TagStage.HttpStatus };
    case TagStage.HttpStatus:
      if (/^HTTP \d+$/.test(tag)) {
        entry.httpStatus = Number(tag.slice(5));
        return { recognized: true, nextStage: TagStage.Stage };
      }
      return { recognized: false, nextStage: TagStage.Stage };
    case TagStage.Stage:
      if ((TASK_ACTION_STAGES as readonly string[]).includes(tag)) {
        entry.taskActionStage = tag;
        return { recognized: true, nextStage: TagStage.Done };
      }
      return { recognized: false, nextStage: TagStage.Done };
    default:
      return { recognized: false, nextStage: TagStage.Done };
  }
}

function applyKeyedTail(entry: SystemLogEntry, keyed: Array<{ key: KeyedTailKey; value: string }>): void {
  for (const { key, value } of keyed) {
    switch (key) {
      case 'params':
        entry.apiParams = tryParseJson(value);
        break;
      case 'response':
        entry.apiResponse = tryParseJson(value);
        break;
      case 'result':
        entry.taskResult = tryParseJson(value);
        break;
      case 'meta': {
        const meta = tryParseJson(value);
        if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
          entry.meta = meta as Record<string, unknown>;
        }
        break;
      }
    }
  }
}

/** 解析单行；不符合格式时返回 null */
export function parseLogLine(line: string, lineIndex: number, fileName: string): ParsedLogLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const match = LINE_PATTERN.exec(trimmed);
  if (!match) return null;
  const [, timestamp, level, module, rest] = match;

  const createdAt = parseTimestampToEpoch(timestamp);
  if (Number.isNaN(createdAt)) return null;

  const entry: SystemLogEntry = {
    id: `${fileName}#${lineIndex}`,
    timestamp,
    createdAt,
    level: asLogLevel(level),
    message: '',
  };
  const parsedModule = asLogModule(module);
  if (parsedModule) {
    entry.module = parsedModule;
  }

  // 标签段：逐个消费 [xxx]。未识别时推进阶段并把同一个标签重新交给下一阶段
  // （导出顺序固定且各段可省略：不带 apiMethod 的条目，method 位就是 url/HTTP/stage/msgType）；
  // 到 Done 仍不识别才是消息起点
  let cursor = rest;
  let stage = TagStage.Event;
  while (cursor.startsWith('[')) {
    const close = cursor.indexOf(']');
    // 找不到闭合说明这个 [ 属于消息正文
    if (close < 0) break;
    const tag = cursor.slice(1, close);
    const verdict = applyTag(entry, tag, stage);
    if (!verdict.recognized) {
      if (verdict.nextStage === TagStage.Done) break;
      stage = verdict.nextStage;
      continue;
    }
    stage = verdict.nextStage;
    cursor = cursor.slice(close + 1);
    if (cursor.startsWith(' ')) cursor = cursor.slice(1);
  }

  // 消息 + details + 带键尾段
  const { message, details, keyed } = splitMessageAndTail(cursor);
  entry.message = message;
  if (details) entry.details = details;
  applyKeyedTail(entry, keyed);

  return { entry, agent: readAgentTraceMeta(entry) };
}

/** 解析整份日志文本 */
export function parseLogFileText(text: string, fileName: string): ParsedLogFile {
  const lines = text.split(/\r?\n/);
  const parsed: ParsedLogLine[] = [];
  const unparsed: string[] = [];
  let agentEventCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    // 会话横幅（主进程日志文件首行）：# ===== ... =====
    if (line.trim().startsWith('#')) continue;
    const result = parseLogLine(line, i, fileName);
    if (result) {
      parsed.push(result);
      if (result.agent) agentEventCount += 1;
    } else {
      unparsed.push(line);
    }
  }
  return { fileName, lines: parsed, unparsed, agentEventCount };
}
