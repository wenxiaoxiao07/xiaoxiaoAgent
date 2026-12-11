import { runLoop, type AgentEvent } from "../agent/loop.js";
import {
  CONTEXT_CONFIG,
  CONTEXT_ENABLED,
  MAX_STEPS,
  MODEL,
  REPEAT_MAX_TIMES,
  REPEAT_WINDOW_STEPS,
  SUMMARY_MAX_TOKENS,
  SYSTEM_PROMPT,
  createClient,
} from "../agent/system.js";
import type { ChatMessage, CompactionRecord } from "../context/types.js";
import { createRuntimeToolSet } from "../mcp/adaptor.js";
import type { McpManager } from "../mcp/manager.js";
import { PermissionManager, type Ask } from "../permissions.js";
import { createDelegateTool } from "../subagents/delegate.js";
import {
  SessionStore,
  defaultSessionsRoot,
  pendingResultContent,
  replaySession,
} from "../session/index.js";

export interface RunOptions {
  ask: Ask;
  emit: (event: AgentEvent) => void;
  signal?: AbortSignal;
  /** 拿到真正的 sessionId（新建会话时由 store 生成） */
  onSession: (sessionId: string) => void;
  /** 会话确定后、循环开始前触发（用于广播 run_started） */
  onStarted?: (sessionId: string, text: string) => void;
}

export interface RunResult {
  sessionId: string;
  reply: string;
  steps: number;
}

/**
 * 全局串行执行器：同一时刻只跑一个 Agent 回合。
 * 每个回合都从磁盘重新 open + replay，天然支持崩溃后接着跑。
 */
export class RunManager {
  private tail: Promise<void> = Promise.resolve();
  private currentSessionId: string | null = null;

  constructor(
    private readonly sessionsRoot = defaultSessionsRoot(process.cwd()),
    private readonly mcpManager?: McpManager,
  ) {}

  /** 正在执行的会话 id（没有运行时为 null）。 */
  activeSessionId(): string | null {
    return this.currentSessionId;
  }

  run(sessionId: string | null, text: string, options: RunOptions): Promise<RunResult> {
    const task = this.tail.then(() => this.execute(sessionId, text, options));
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async execute(
    sessionId: string | null,
    text: string,
    options: RunOptions,
  ): Promise<RunResult> {
    const permissions = new PermissionManager({ ask: options.ask });

    let store: SessionStore;
    let messages: ChatMessage[];
    let messageSeqs: number[];
    let lastCompaction: CompactionRecord | undefined;
    let activeId = sessionId;

    if (activeId) {
      const opened = SessionStore.open(activeId, process.cwd(), this.sessionsRoot);
      store = opened.store;
      const state = replaySession(opened.events, SYSTEM_PROMPT);
      messages = state.messages;
      messageSeqs = state.messageSeqs;
      lastCompaction = state.lastCompaction;

      for (const item of state.pending) {
        const content = pendingResultContent(item);
        const event = store.append({
          type: "tool_result",
          toolCallId: item.toolCallId,
          content,
        });
        messages.push({ role: "tool", tool_call_id: item.toolCallId, content });
        messageSeqs.push(event.seq);
      }

      const userEvent = store.append({ type: "user_message", content: text });
      messages.push({ role: "user", content: text });
      messageSeqs.push(userEvent.seq);
    } else {
      store = SessionStore.create(process.cwd(), this.sessionsRoot, { model: MODEL });
      activeId = store.sessionId;
      const userEvent = store.append({ type: "user_message", content: text });
      messages = [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ];
      messageSeqs = [0, userEvent.seq];
    }

    this.currentSessionId = activeId;
    options.onSession(activeId);
    options.onStarted?.(activeId, text);

    const client = createClient();

    try {
      // 先刷新 MCP 工具目录，再构建本轮工具集，避免漏掉刚连接的 Server。
      await this.mcpManager?.refreshAll();
      const tools = createRuntimeToolSet(this.mcpManager, permissions);
      tools.register(
        createDelegateTool({
          parentPermission: permissions,
          parentTools: tools,
          client,
          model: MODEL,
          parentSessionId: activeId,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );

      const result = await runLoop({
        store,
        messages,
        messageSeqs,
        ...(lastCompaction ? { lastCompaction } : {}),
        systemPrompt: SYSTEM_PROMPT,
        client,
        model: MODEL,
        tools,
        emit: options.emit,
        ...(options.signal ? { signal: options.signal } : {}),
        maxSteps: MAX_STEPS,
        repeatWindowSteps: REPEAT_WINDOW_STEPS,
        repeatMaxTimes: REPEAT_MAX_TIMES,
        contextConfig: CONTEXT_CONFIG,
        contextEnabled: CONTEXT_ENABLED,
        summaryMaxTokens: SUMMARY_MAX_TOKENS,
      });
      return { sessionId: activeId, ...result };
    } finally {
      store.close();
      this.currentSessionId = null;
    }
  }
}
