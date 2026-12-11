import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { SessionEvent, SessionEventSink, SessionPayload, StoredSession } from "./types.js";
import { SESSION_SCHEMA_VERSION } from "./types.js";

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const LOCK_FILE = "lock";

export function defaultSessionsRoot(workspace: string): string {
  return process.env.NAMI_SESSION_DIR ?? join(workspace, ".agent", "sessions");
}

interface ReadResult {
  events: SessionEvent[];
  truncated: boolean;
  validBytes: number;
}

/** 读取事件文件；最后一行写坏时只保留完整行（truncated=true）。 */
export function readEventsFile(path: string): ReadResult {
  let buffer: Buffer;
  try {
    buffer = readFileSync(path);
  } catch {
    return { events: [], truncated: false, validBytes: 0 };
  }

  const events: SessionEvent[] = [];
  let lineStart = 0;
  let validBytes = 0;
  let truncated = false;

  while (lineStart < buffer.length) {
    const newline = buffer.indexOf(0x0a, lineStart);
    if (newline === -1) {
      // 结尾没有换行：半行，丢弃
      truncated = true;
      break;
    }
    const line = buffer.subarray(lineStart, newline).toString("utf8").trim();
    lineStart = newline + 1;
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as SessionEvent;
      if (parsed && typeof parsed.seq === "number" && typeof parsed.type === "string") {
        events.push(parsed);
        validBytes = lineStart;
      } else {
        truncated = true;
        break;
      }
    } catch {
      truncated = true;
      break;
    }
  }

  return { events, truncated, validBytes };
}

export function listSessions(sessionsRoot: string): StoredSession[] {
  let entries: string[];
  try {
    entries = readdirSync(sessionsRoot);
  } catch {
    return [];
  }
  const sessions: StoredSession[] = [];
  for (const sessionId of entries) {
    if (!SESSION_ID_RE.test(sessionId)) continue;
    const dir = join(sessionsRoot, sessionId);
    const path = join(dir, "events.jsonl");
    try {
      const stat = statSync(path);
      if (stat.isFile()) sessions.push({ sessionId, path, mtime: stat.mtimeMs });
    } catch {
      // 不是完整会话，跳过
    }
  }
  return sessions.sort((a, b) => b.sessionId.localeCompare(a.sessionId));
}

function sessionIdNow(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-` +
    randomBytes(3).toString("hex")
  );
}

export class SessionStore implements SessionEventSink {
  readonly sessionId: string;
  readonly dir: string;
  readonly eventsPath: string;
  private readonly lockPath: string;
  private seq: number;
  private closed = false;
  private ownsLock = false;

  private constructor(sessionId: string, dir: string, seq: number) {
    this.sessionId = sessionId;
    this.dir = dir;
    this.eventsPath = join(dir, "events.jsonl");
    this.lockPath = join(dir, LOCK_FILE);
    this.seq = seq;
  }

  /** 新建会话：建目录、拿锁、写 session_start，返回实例。 */
  static create(workspace: string, sessionsRoot: string, info: { model: string }): SessionStore {
    const sessionId = sessionIdNow();
    const dir = join(sessionsRoot, sessionId);
    mkdirSync(dir, { recursive: true });

    const store = new SessionStore(sessionId, dir, 0);
    store.acquireLock();
    store.append({
      type: "session_start",
      model: info.model,
      workspace: resolve(workspace),
    });
    return store;
  }

  /** 打开已有会话：拿锁、读取事件、截断写坏的最后一行。 */
  static open(
    sessionId: string,
    workspace: string,
    sessionsRoot: string,
  ): { store: SessionStore; events: SessionEvent[]; truncated: boolean } {
    if (!SESSION_ID_RE.test(sessionId)) throw new Error(`非法的会话 ID：${sessionId}`);
    const dir = join(sessionsRoot, sessionId);
    if (!existsSync(dir)) throw new Error(`会话不存在：${sessionId}`);

    // 先读一遍确定 seq，再拿锁，避免拿到锁后读取旧文件
    const firstRead = readEventsFile(join(dir, "events.jsonl"));
    const lastSeq = firstRead.events.length > 0 ? firstRead.events[firstRead.events.length - 1].seq : 0;
    const store = new SessionStore(sessionId, dir, lastSeq);
    store.acquireLock();

    const read = readEventsFile(store.eventsPath);
    if (read.truncated) {
      truncateSync(store.eventsPath, read.validBytes);
    }
    return { store, events: read.events, truncated: read.truncated };
  }

  get lastSeq(): number {
    return this.seq;
  }

  /** 追加一条事件并 fsync，返回补齐 v/seq/ts 后的完整事件。 */
  append(payload: SessionPayload): SessionEvent {
    if (this.closed) throw new Error("会话已关闭");
    this.seq += 1;
    const event = {
      ...payload,
      v: SESSION_SCHEMA_VERSION,
      seq: this.seq,
      ts: new Date().toISOString(),
    } as SessionEvent;

    const line = `${JSON.stringify(event)}\n`;
    const fd = openSync(this.eventsPath, "a");
    try {
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return event;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsLock) {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // 锁文件可能已被清理
      }
      this.ownsLock = false;
    }
  }

  private acquireLock(): void {
    try {
      const fd = openSync(this.lockPath, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }));
      closeSync(fd);
      this.ownsLock = true;
    } catch {
      if (!this.tryRemoveStaleLock()) {
        throw new Error(`会话正被另一个进程使用（${this.lockPath}），请稍后再试或删除该锁文件`);
      }
      const fd = openSync(this.lockPath, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }));
      closeSync(fd);
      this.ownsLock = true;
    }
  }

  private tryRemoveStaleLock(): boolean {
    try {
      const raw = readFileSync(this.lockPath, "utf8");
      const info = JSON.parse(raw) as { pid?: number };
      if (typeof info.pid === "number" && info.pid !== process.pid && isProcessAlive(info.pid)) {
        return false;
      }
      unlinkSync(this.lockPath);
      return true;
    } catch {
      return false;
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
