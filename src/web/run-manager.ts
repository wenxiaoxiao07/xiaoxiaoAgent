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
import { PlanController } from "../plan/controller.js";
import { buildExecutionPrompt, buildPlanModePrompt } from "../plan/prompt.js";
import { addExecutionPlanTools, createPlanToolSet } from "../plan/toolset.js";
import type { Plan } from "../plan/types.js";
import {
  SessionStore,
  defaultSessionsRoot,
  pendingResultContent,
  replaySession,
} from "../session/index.js";

export type RunMode = "chat" | "plan" | "execute";

export interface RunOptions {
  ask: Ask;
  /** chat = 普通对话；plan = 只读规划；execute = 执行已批准计划。 */
  mode?: RunMode;
  emit: (event: AgentEvent) => void;
  signal?: AbortSignal;
  /** 拿到真正的 sessionId（新建会话时由 store 生成） */
  onSession: (sessionId: string) => void;
  /** 会话确定后、循环开始前触发（用于广播 run_started） */
  onStarted?: (sessionId: string, text: string, hidden?: boolean) => void;
  /** 执行已批准计划时写入内部指令，不在聊天记录里显示成用户消息。 */
  hideUserMessage?: boolean;
}

export interface RunResult {
  sessionId: string;
  reply: string;
  steps: number;
  plan?: Plan;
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

  /** 用户批准/拒绝计划；只写计划事件，不启动执行。 */
  decidePlan(
    sessionId: string,
    planId: string,
    revision: number,
    decision: "approved" | "rejected",
    reason?: string,
  ): { ok: boolean; plan?: Plan; error?: string } {
    if (!sessionId) return { ok: false, error: "缺少 sessionId" };
    let opened;
    try {
      opened = SessionStore.open(sessionId, process.cwd(), this.sessionsRoot);
    } catch (error: unknown) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    try {
      const state = replaySession(opened.events, SYSTEM_PROMPT);
      if (!state.plan) return { ok: false, error: "会话中没有计划" };
      const controller = new PlanController(opened.store, sessionId, state.plan);
      const result =
        decision === "approved"
          ? controller.approve(planId, revision)
          : controller.reject(planId, revision, reason);
      if (result !== "approved" && result !== "rejected") return { ok: false, error: result };
      return { ok: true, ...(controller.current ? { plan: controller.current } : {}) };
    } finally {
      opened.store.close();
    }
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
    let restoredPlan: Plan | undefined;
    let activeId = sessionId;

    if (activeId) {
      const opened = SessionStore.open(activeId, process.cwd(), this.sessionsRoot);
      store = opened.store;
      const state = replaySession(opened.events, SYSTEM_PROMPT);
      messages = state.messages;
      messageSeqs = state.messageSeqs;
      lastCompaction = state.lastCompaction;
      restoredPlan = state.plan;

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

      const userEvent = store.append({
        type: "user_message",
        content: text,
        ...(options.hideUserMessage ? { hidden: true } : {}),
      });
      messages.push({ role: "user", content: text });
      messageSeqs.push(userEvent.seq);
    } else {
      store = SessionStore.create(process.cwd(), this.sessionsRoot, { model: MODEL });
      activeId = store.sessionId;
      const userEvent = store.append({
        type: "user_message",
        content: text,
        ...(options.hideUserMessage ? { hidden: true } : {}),
      });
      messages = [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ];
      messageSeqs = [0, userEvent.seq];
    }

    this.currentSessionId = activeId;
    options.onSession(activeId);
    options.onStarted?.(activeId, text, options.hideUserMessage);

    const client = createClient();
    const mode = options.mode ?? "chat";

    try {
      let controller: PlanController | undefined;
      if (mode !== "chat") {
        controller = new PlanController(store, activeId, restoredPlan, (plan) => {
          options.emit({ type: "plan_state", plan });
        });
      }

      let tools: ReturnType<typeof createRuntimeToolSet>;
      let systemPrompt = SYSTEM_PROMPT;

      if (mode === "plan") {
        tools = createPlanToolSet(permissions, controller as PlanController);
        systemPrompt = buildPlanModePrompt(SYSTEM_PROMPT);
      } else {
        // 先刷新 MCP 工具目录，再构建本轮工具集，避免漏掉刚连接的 Server。
        await this.mcpManager?.refreshAll();
        tools = createRuntimeToolSet(this.mcpManager, permissions);

        if (mode === "execute") {
          const currentPlan = controller?.current;
          if (!currentPlan) throw new Error("计划不存在，无法执行");
          if (currentPlan.status === "approved") controller?.startExecution();
          else if (currentPlan.status !== "executing") {
            throw new Error(`计划当前状态是 ${currentPlan.status}，不能执行`);
          }
          addExecutionPlanTools(tools, controller as PlanController);
          systemPrompt = buildExecutionPrompt(
            SYSTEM_PROMPT,
            controller?.current ?? currentPlan,
          );
        } else {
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
        }
      }

      const result = await runLoop({
        store,
        messages,
        messageSeqs,
        ...(lastCompaction ? { lastCompaction } : {}),
        systemPrompt,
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
      return {
        sessionId: activeId,
        ...result,
        ...(controller?.current ? { plan: controller.current } : {}),
      };
    } finally {
      store.close();
      this.currentSessionId = null;
    }
  }
}
