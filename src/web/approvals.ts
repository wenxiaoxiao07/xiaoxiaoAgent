import { randomUUID } from "node:crypto";
import { REMEMBERABLE, type Ask, type AskOutcome, type ToolMeta } from "../permissions.js";

interface PendingApproval {
  sessionId: string;
  resolve: (outcome: AskOutcome) => void;
  timer: NodeJS.Timeout;
}

type Sender = (message: unknown) => void;

/**
 * 把 permissions 的 ask 注入点接到 WebSocket：
 * 前端弹窗 → approval 消息 → resolve AskOutcome。
 */
export class ApprovalBroker {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(
    private readonly sender: Sender,
    private readonly timeoutMs = 120_000,
  ) {}

  askFor(sessionId: string): Ask {
    return (name, args, meta?: ToolMeta) =>
      new Promise<AskOutcome>((resolve) => {
        const requestId = randomUUID();
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          this.sender({
            type: "approval_result",
            requestId,
            allowed: false,
            reason: "确认超时",
          });
          resolve({ answer: "n", note: "确认超时（120 秒内没有收到答复）" });
        }, this.timeoutMs);
        timer.unref?.();

        this.pending.set(requestId, { sessionId, resolve, timer });
        this.sender({
          type: "approval_request",
          requestId,
          sessionId,
          name,
          args,
          ...(meta ? { meta } : {}),
          rememberable: REMEMBERABLE.has(name),
          timeoutMs: this.timeoutMs,
        });
      });
  }

  respond(requestId: string, answer: "y" | "n" | "a", note?: string): boolean {
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    this.sender({
      type: "approval_result",
      requestId,
      allowed: answer !== "n",
      ...(answer === "n" && note ? { note } : {}),
    });
    pending.resolve({ answer, ...(note ? { note } : {}) });
    return true;
  }

  cancelSession(sessionId: string, reason = "连接已断开"): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.sessionId !== sessionId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      pending.resolve({ answer: "n", note: reason });
    }
  }

  cancelAll(reason = "服务关闭"): void {
    for (const [requestId, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      pending.resolve({ answer: "n", note: reason });
    }
  }
}
