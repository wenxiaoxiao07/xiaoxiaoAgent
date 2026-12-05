import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SessionStore,
  listSessions,
  pendingResultContent,
  readEventsFile,
  replaySession,
} from "../src/session/index.js";
import type { SessionEvent } from "../src/session/types.js";

let passed = 0;
let failed = 0;

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error instanceof Error ? error.message : String(error)}`);
  }
}

const SYSTEM = "你是一个测试助手。";
const root = mkdtempSync(join(tmpdir(), "dsh-session-"));
const workspace = join(root, "workspace");
const sessionsRoot = join(root, "sessions");

function eventsOf(store: SessionStore): SessionEvent[] {
  return readEventsFile(store.eventsPath).events;
}

async function main(): Promise<void> {
  console.log("会话持久化测试");

  check("新建会话：写 session_start 且 seq 从 1 开始", () => {
    const store = SessionStore.create(workspace, sessionsRoot, { model: "deepseek-chat" });
    try {
      const events = eventsOf(store);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "session_start");
      assert.equal(events[0].seq, 1);
      assert.equal(events[0].v, 1);
    } finally {
      store.close();
    }
  });

  check("追加事件：seq 连续、fsync 后可完整读回", () => {
    const store = SessionStore.create(workspace, sessionsRoot, { model: "test" });
    try {
      store.append({ type: "user_message", content: "你好" });
      store.append({ type: "assistant_message", content: "你好，有什么可以帮你？", toolCalls: [] });
      const events = eventsOf(store);
      assert.deepEqual(events.map((event) => event.seq), [1, 2, 3]);
      assert.deepEqual(events.map((event) => event.type), [
        "session_start",
        "user_message",
        "assistant_message",
      ]);
    } finally {
      store.close();
    }
  });

  check("重放：user/assistant 还原成消息", () => {
    const events: SessionEvent[] = [
      { v: 1, seq: 1, ts: new Date().toISOString(), type: "user_message", content: "读文件" },
      {
        v: 1,
        seq: 2,
        ts: new Date().toISOString(),
        type: "assistant_message",
        content: "好的",
        toolCalls: [],
      },
    ];
    const state = replaySession(events, SYSTEM);
    assert.equal(state.messages.length, 3);
    assert.equal(state.messages[0].role, "system");
    assert.equal(state.messages[1].role, "user");
    assert.equal(state.messages[2].role, "assistant");
    assert.deepEqual(state.messageSeqs, [0, 1, 2]);
    assert.equal(state.pending.length, 0);
  });

  check("重放工具调用：tool_started + tool_result 形成完整消息对", () => {
    const events: SessionEvent[] = [
      {
        v: 1,
        seq: 1,
        ts: new Date().toISOString(),
        type: "assistant_message",
        content: null,
        toolCalls: [{ id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' }],
      },
      { v: 1, seq: 2, ts: new Date().toISOString(), type: "tool_started", toolCallId: "call_1", name: "read_file" },
      {
        v: 1,
        seq: 3,
        ts: new Date().toISOString(),
        type: "tool_result",
        toolCallId: "call_1",
        content: "hello",
      },
    ];
    const state = replaySession(events, SYSTEM);
    assert.equal(state.messages.length, 3);
    assert.deepEqual(state.messages[2], {
      role: "tool",
      tool_call_id: "call_1",
      content: "hello",
    });
    assert.equal(state.pending.length, 0);
  });

  check("中断恢复：有 tool_started 无结果 → 结果未知", () => {
    const events: SessionEvent[] = [
      {
        v: 1,
        seq: 1,
        ts: new Date().toISOString(),
        type: "assistant_message",
        content: null,
        toolCalls: [{ id: "call_1", name: "write_file", arguments: '{"path":"a.txt","content":"x"}' }],
      },
      { v: 1, seq: 2, ts: new Date().toISOString(), type: "tool_started", toolCallId: "call_1", name: "write_file" },
    ];
    const state = replaySession(events, SYSTEM);
    assert.equal(state.pending.length, 1);
    assert.equal(state.pending[0].status, "started");
    assert.match(pendingResultContent(state.pending[0]), /结果未知/);
  });

  check("中断恢复：没有 tool_started → 未执行、可安全重试", () => {
    const events: SessionEvent[] = [
      {
        v: 1,
        seq: 1,
        ts: new Date().toISOString(),
        type: "assistant_message",
        content: null,
        toolCalls: [{ id: "call_1", name: "run_shell", arguments: '{"command":"dir"}' }],
      },
    ];
    const state = replaySession(events, SYSTEM);
    assert.equal(state.pending.length, 1);
    assert.equal(state.pending[0].status, "not_started");
    assert.match(pendingResultContent(state.pending[0]), /尚未执行/);
  });

  check("重放压缩事件：替换被覆盖的历史、保留尾部", () => {
    const events: SessionEvent[] = [
      { v: 1, seq: 1, ts: new Date().toISOString(), type: "user_message", content: "旧任务" },
      {
        v: 1,
        seq: 2,
        ts: new Date().toISOString(),
        type: "assistant_message",
        content: "旧回复",
        toolCalls: [],
      },
      {
        v: 1,
        seq: 3,
        ts: new Date().toISOString(),
        type: "user_message",
        content: "新任务",
      },
      {
        v: 1,
        seq: 4,
        ts: new Date().toISOString(),
        type: "compaction",
        replacedThroughSeq: 3,
        summaryText: "<summary>目标：旧任务</summary>",
        doc: {
          goal: "旧任务",
          goalHistory: [],
          constraints: [],
          done: [],
          inProgress: [],
          blocked: [],
          decisions: [],
          nextSteps: [],
          criticalContext: [],
        },
        tokensBefore: 100,
        tokensAfter: 50,
        degraded: false,
      },
      {
        v: 1,
        seq: 5,
        ts: new Date().toISOString(),
        type: "assistant_message",
        content: "继续",
        toolCalls: [],
      },
    ];
    const state = replaySession(events, SYSTEM);
    assert.equal(state.messages.length, 3);
    assert.equal(state.messages[0].role, "system");
    assert.equal(state.messages[1].role, "user");
    assert.match(String(state.messages[1].content), /summary/);
    assert.equal(state.messages[2].role, "assistant");
    assert.equal(state.lastCompaction?.tokensAfter, 50);
    assert.deepEqual(state.messageSeqs, [0, 4, 5]);
  });

  check("读取：最后一行写坏时只保留完整事件", () => {
    const store = SessionStore.create(workspace, sessionsRoot, { model: "test" });
    try {
      store.append({ type: "user_message", content: "完整" });
      appendFileSync(store.eventsPath, '{"v":1,"seq":99,"type":"user_message"\n');
      const read = readEventsFile(store.eventsPath);
      assert.equal(read.truncated, true);
      assert.equal(read.events.length, 2);
      const second = read.events[1];
      assert.equal(second.type, "user_message");
      if (second.type === "user_message") assert.equal(second.content, "完整");
    } finally {
      store.close();
    }
  });

  check("打开会话：自动截断半行且 seq 接着最后完整事件", () => {
    const store = SessionStore.create(workspace, sessionsRoot, { model: "test" });
    const id = store.sessionId;
    store.append({ type: "user_message", content: "abc" });
    appendFileSync(store.eventsPath, '{"v":1,"seq":999');
    store.close();

    const opened = SessionStore.open(id, workspace, sessionsRoot);
    try {
      assert.equal(opened.truncated, true);
      assert.equal(opened.events.length, 2);
      const appended = opened.store.append({ type: "user_message", content: "def" });
      assert.equal(appended.seq, 3);
      const raw = readFileSync(opened.store.eventsPath, "utf8");
      assert.equal(raw.includes('"seq":999'), false);
    } finally {
      opened.store.close();
    }
  });

  check("列表：按会话 ID 倒序，忽略不完整目录", () => {
    const sessions = listSessions(sessionsRoot);
    assert.ok(sessions.length >= 1);
    const sorted = [...sessions].sort((a, b) => b.sessionId.localeCompare(a.sessionId));
    assert.deepEqual(sessions.map((item) => item.sessionId), sorted.map((item) => item.sessionId));
  });

  check("run_end 事件不参与消息重放", () => {
    const events: SessionEvent[] = [
      { v: 1, seq: 1, ts: new Date().toISOString(), type: "user_message", content: "x" },
      { v: 1, seq: 2, ts: new Date().toISOString(), type: "run_end", reason: "completed" },
    ];
    const state = replaySession(events, SYSTEM);
    assert.equal(state.messages.length, 2);
  });

  check("构造完整恢复场景：补合成结果后可继续", () => {
    const events: SessionEvent[] = [
      {
        v: 1,
        seq: 1,
        ts: new Date().toISOString(),
        type: "assistant_message",
        content: null,
        toolCalls: [{ id: "call_1", name: "run_shell", arguments: '{"command":"git status"}' }],
      },
      { v: 1, seq: 2, ts: new Date().toISOString(), type: "tool_started", toolCallId: "call_1", name: "run_shell" },
    ];
    const state = replaySession(events, SYSTEM);
    for (const pending of state.pending) {
      state.messages.push({
        role: "tool",
        tool_call_id: pending.toolCallId,
        content: pendingResultContent(pending),
      });
    }
    assert.equal(state.messages.length, 3);
    assert.equal(state.messages[2].role, "tool");
  });

  rmSync(root, { recursive: true, force: true });

  console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed}/${passed + failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
