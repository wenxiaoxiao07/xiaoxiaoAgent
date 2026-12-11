import {
  SESSION_SCHEMA_VERSION,
  type SessionEvent,
  type SessionEventSink,
  type SessionPayload,
} from "../session/types.js";

/**
 * 子智能体的一次性事件存储：只留在内存里，不写父会话。
 * 运行结束后由编排器按需写成 trace 文件。
 */
export class MemorySessionStore implements SessionEventSink {
  readonly sessionId: string;
  readonly events: SessionEvent[] = [];
  private seq = 0;
  private closed = false;

  constructor(sessionId = "subagent") {
    this.sessionId = sessionId;
  }

  get lastSeq(): number {
    return this.seq;
  }

  append(payload: SessionPayload): SessionEvent {
    if (this.closed) throw new Error("会话已关闭");
    this.seq += 1;
    const event = {
      ...payload,
      v: SESSION_SCHEMA_VERSION,
      seq: this.seq,
      ts: new Date().toISOString(),
    } as SessionEvent;
    this.events.push(event);
    return event;
  }

  close(): void {
    this.closed = true;
  }
}
