/**
 * 重复工具调用检测（滑动窗口）。
 *
 * 背景：runLoop 的步数上限从 20 提到 50 后，长任务天然会在中间隔性地重复执行
 * 同一条命令（例如每改完一处就重跑一次自检），旧实现用「整个 run 内的累计次数」
 * 判定重复，会把这类正常行为误判成死循环。
 *
 * 现方案：只保留最近 N 步内的调用记录，同一签名在窗口内出现次数超过阈值才判定重复；
 * 滚动出现在窗口内（例如 A B A B A）同样会被拦住，真正的死循环检测能力不下降。
 */

/** 默认窗口：只回溯最近 8 步。 */
export const DEFAULT_REPEAT_WINDOW_STEPS = 8;
/** 默认阈值：同一签名在窗口内出现超过 2 次（即第 3 次）判定为重复。 */
export const DEFAULT_REPEAT_MAX_TIMES = 2;

export interface RepeatGuardConfig {
  /** 回溯窗口步数，<= 0 表示不启用检测。 */
  windowSteps: number;
  /** 窗口内同一签名允许的最大次数，超过即判定重复。 */
  maxTimes: number;
}

export interface RepeatRecord {
  /** 工具名 + 参数构成的签名。 */
  signature: string;
  /** 该调用发生在第几步。 */
  step: number;
}

export interface RepeatCheckResult {
  /** 是否判定为重复调用。 */
  repeated: boolean;
  /** 该签名在窗口内已出现的次数（不含本次）。 */
  timesInWindow: number;
}

/**
 * 滑动窗口重复调用守卫。
 * 记录按插入顺序保存，每次检查时先淘汰窗口外的旧记录，再统计次数。
 */
export class RepeatGuard {
  private readonly config: RepeatGuardConfig;
  private readonly records: RepeatRecord[] = [];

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

  /** 窗口内允许的最大重复次数，供提示文案使用。 */
  get maxTimes(): number {
    return this.config.maxTimes;
  }

  /**
   * 检查一次调用是否重复，并把本次调用记入窗口。
   * 返回 repeated=true 时调用方应跳过执行，直接回一条提示给模型。
   */
  check(signature: string, step: number): RepeatCheckResult {
    if (!this.enabled) return { repeated: false, timesInWindow: 0 };

    this.evict(step);

    const timesInWindow = this.records.filter((record) => record.signature === signature).length;
    this.records.push({ signature, step });

    return { repeated: timesInWindow >= this.config.maxTimes, timesInWindow };
  }

  /** 淘汰落在窗口之外（含边界）的历史记录。 */
  private evict(step: number): void {
    const earliest = step - this.config.windowSteps;
    let drop = 0;
    while (drop < this.records.length && this.records[drop].step <= earliest) drop += 1;
    if (drop > 0) this.records.splice(0, drop);
  }
}

/** 由工具名与原始参数拼出签名；参数按原样拼接，避免 JSON 重排带来的额外开销。 */
export function callSignature(name: string, rawArgs: string): string {
  return `${name}:${rawArgs}`;
}
