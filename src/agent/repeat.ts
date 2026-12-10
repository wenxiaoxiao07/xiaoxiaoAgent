/**
 * 重复工具调用检测（滑动窗口 + 状态/结果判据）。
 *
 * 背景：runLoop 的步数上限从 20 提到 50 后，长任务天然会反复执行同一条命令
 * （改一处 → 跑一次测试），旧实现用「整个 run 内的累计次数」判定重复，会把
 * 这类正常行为误判成死循环。
 *
 * 现方案有两条判据：
 * - R1 状态未变：同一签名上次执行之后，工作区没有任何写入，再执行必然得到同样结果；
 * - R2 结果相同：该签名最近 maxTimes 次执行的结果摘要全部相同。
 * 只有真正执行过的调用才写入记录；写文件等有进展的操作会更新 mutationStep。
 */

import { createHash } from "node:crypto";

/** 默认窗口：只回溯最近 13 步。 */
export const DEFAULT_REPEAT_WINDOW_STEPS = 13;
/**
 * 默认阈值：连续相同结果的次数达到 3 次后，第 4 次判定为重复。
 * 允许前 3 次是刻意的：长任务里「读一遍 → 改一处 → 跑一次测试」会反复使用
 * 同一工具，过早拦截会打断正常的验证节奏。
 */
export const DEFAULT_REPEAT_MAX_TIMES = 3;

export interface RepeatGuardConfig {
  /** 回溯窗口步数，<= 0 表示不启用检测。 */
  windowSteps: number;
  /** 窗口内同一签名连续得到相同结果的最大次数，超过即判定重复。 */
  maxTimes: number;
}

export interface RepeatRecord {
  signature: string;
  step: number;
  /** 结果文本的 sha1（完整文本，不做截断后再哈希）。 */
  digest: string;
  /** 结果文本前 1200 字符，用于拦截时回放。 */
  text: string;
}

export type RepeatReason = "no-progress" | "same-result";

export interface RepeatCheckResult {
  repeated: boolean;
  reason?: RepeatReason;
  /** 窗口内该签名已出现的次数（不含本次）。 */
  timesInWindow: number;
  /** 被拦时可回放的上次结果（已截断）。 */
  replay?: string;
  /** 被拦时对应记录所在的步数，用于文案。 */
  replayStep?: number;
}

/**
 * 滑动窗口重复调用守卫。
 * 记录按插入顺序保存，每次检查时先淘汰窗口外的旧记录，再按 R1/R2 判断。
 */
export class RepeatGuard {
  private readonly config: RepeatGuardConfig;
  private records: RepeatRecord[] = [];
  private mutationStep = -1;

  constructor(config: Partial<RepeatGuardConfig> = {}) {
    this.config = {
      windowSteps: config.windowSteps ?? DEFAULT_REPEAT_WINDOW_STEPS,
      maxTimes: config.maxTimes ?? DEFAULT_REPEAT_MAX_TIMES,
    };
  }

  get enabled(): boolean {
    return this.config.windowSteps > 0 && this.config.maxTimes >= 1;
  }

  /** 回溯窗口步数，供提示文案使用。 */
  get windowSteps(): number {
    return this.config.windowSteps;
  }

  /** 窗口内允许的连续相同结果次数，供提示文案使用。 */
  get maxTimes(): number {
    return this.config.maxTimes;
  }

  /** 当前保留的记录数，供测试和诊断使用。 */
  get size(): number {
    return this.records.length;
  }

  /**
   * 只检查、不记录。调用方应在确认工具真正执行后调用 record()。
   * 这样被权限拒绝、参数错误提前拦下的调用不会占用窗口。
   */
  inspect(signature: string, step: number): RepeatCheckResult {
    if (!this.enabled) return { repeated: false, timesInWindow: 0 };

    this.evict(step);

    const same = this.records.filter((record) => record.signature === signature);
    if (same.length === 0) return { repeated: false, timesInWindow: 0 };

    const last = same[same.length - 1]!;
    // R1：上次执行之后没有发生任何写入，再执行只会得到同样结果。
    if (last.step > this.mutationStep) {
      return {
        repeated: true,
        reason: "no-progress",
        timesInWindow: same.length,
        replay: last.text,
        replayStep: last.step,
      };
    }

    // R2：最近 maxTimes 次执行的结果摘要全部相同。
    if (same.length >= this.config.maxTimes) {
      const recent = same.slice(-this.config.maxTimes);
      const firstDigest = recent[0]!.digest;
      if (recent.every((record) => record.digest === firstDigest)) {
        return {
          repeated: true,
          reason: "same-result",
          timesInWindow: same.length,
          replay: last.text,
          replayStep: last.step,
        };
      }
    }

    return { repeated: false, timesInWindow: same.length };
  }

  /** 记录一次真正执行过的调用。被拦截的调用不应调用它。 */
  record(signature: string, step: number, digest: string, text: string): void {
    if (!this.enabled) return;
    this.records.push({ signature, step, digest, text: text.slice(0, 1200) });
  }

  /** 查找同签名、同摘要的最近一条记录，用于执行后的软提示。 */
  findPrior(signature: string, digest: string): RepeatRecord | undefined {
    for (let index = this.records.length - 1; index >= 0; index -= 1) {
      const record = this.records[index]!;
      if (record.signature === signature && record.digest === digest) return record;
    }
    return undefined;
  }

  /**
   * 工作区状态已发生变化（例如成功写入文件），更新 mutationStep。
   * 给了 keepSignature 时清空其它签名的记录，保留自己的记录，避免反复写
   * 同一个文件因为每次清理而永远无法被 R2 识别成循环。
   */
  markMutation(step: number, keepSignature?: string): void {
    this.mutationStep = step;
    if (keepSignature === undefined) {
      this.records.length = 0;
      return;
    }
    this.records = this.records.filter((record) => record.signature === keepSignature);
  }

  /** 淘汰落在窗口之外（含边界）的历史记录。 */
  private evict(step: number): void {
    const earliest = step - this.config.windowSteps;
    let drop = 0;
    while (drop < this.records.length && this.records[drop].step <= earliest) drop += 1;
    if (drop > 0) this.records.splice(0, drop);
  }
}

/** 由工具名与规范化参数拼出签名；参数 key 排序后比较，避免顺序不同造成误判。 */
export function callSignature(name: string, rawArgs: string): string {
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (isPlainObject(parsed)) {
      return `${name}:${JSON.stringify(sortValue(parsed))}`;
    }
  } catch {
    // 非法 JSON 退回原始字符串，交给后续的 JSON.parse 报错。
  }
  return `${name}:${rawArgs}`;
}

/** 结果文本的 sha1，基于完整文本计算，不做截断。 */
export function resultDigest(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** 把命中重复的检查结果格式化成给模型看的提示，前缀保持「重复调用」。 */
export function formatRepeatBlocked(
  result: RepeatCheckResult,
  windowSteps: number,
  fallbackStep: number,
): string {
  const reasonText =
    result.reason === "no-progress"
      ? "上次执行之后工作区没有任何变化，再执行结果只会相同"
      : `同样的调用在最近 ${windowSteps} 步内已连续 ${result.timesInWindow} 次得到相同结果`;
  const step = result.replayStep ?? fallbackStep;
  return (
    `重复调用已跳过：${reasonText}。请基于下面的结果继续，或换一种做法。\n\n` +
    `[第 ${step} 步的相同结果]\n${result.replay ?? ""}`
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortValue(item));
  if (!isPlainObject(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = sortValue(value[key]);
  }
  return sorted;
}
