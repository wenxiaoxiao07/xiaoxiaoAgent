import assert from "node:assert/strict";
import {
  compactMessages,
  degradeMessages,
  estimateContextTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  extractFileOps,
  findCutPoint,
  generateSummary,
  isSummaryMessage,
  mergeDocs,
  renderSummary,
  renderSummaryBody,
  serializeConversation,
  shouldCompact,
  validateSummary,
} from "../src/context/index.js";
import type { ChatMessage, ContextConfig, SummaryDoc } from "../src/context/index.js";

const failures: string[] = [];

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`✅ ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`❌ ${name}\n   ${error instanceof Error ? error.message : String(error)}`);
  }
}

function sampleDoc(): SummaryDoc {
  return {
    goal: "完成上下文压缩模块",
    goalHistory: [],
    constraints: ["TypeScript strict", "不新增依赖"],
    done: ["打通权限系统"],
    inProgress: ["接入上下文压缩"],
    blocked: [],
    decisions: [{ id: "D1", decision: "摘要结构化", rationale: "防止 prompt 漂移" }],
    nextSteps: ["跑通全部测试", "接入 agent.ts"],
    criticalContext: ["工作区：E:\\xiaoxiaoAgent"],
  };
}

function longConversation(): ChatMessage[] {
  return [
    { role: "system", content: "你是助手" },
    { role: "user", content: "任务一：" + "a".repeat(3000) },
    { role: "assistant", content: "好的，开始执行" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"package.json"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "package.json 内容".repeat(100) },
    { role: "assistant", content: "读取完成，继续" },
    { role: "user", content: "任务二：" + "b".repeat(3000) },
    { role: "assistant", content: "处理中" },
  ];
}

const config: ContextConfig = { contextWindow: 800, reserveTokens: 100, keepRecentTokens: 50 };

await test("tokens：中文按 0.75 token/字符估算", () => {
  const tokens = estimateMessageTokens({ role: "user", content: "字".repeat(100) });
  assert.equal(tokens, Math.ceil((8 + 100) * 0.75));
});

await test("tokens：有 usage 时只补算 usage 之后的消息", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "x".repeat(1000) },
    { role: "user", content: "你好".repeat(100) },
  ];
  const tokens = estimateContextTokens(messages, {
    usage: { promptTokens: 500, messageCount: 1 },
    extraChars: 0,
  });
  assert.equal(tokens, 500 + estimateMessagesTokens(messages.slice(1)));
});

await test("shouldCompact：严格大于 window - reserve 才触发", () => {
  assert.equal(shouldCompact(900, config), true);
  assert.equal(shouldCompact(700, config), false);
});

await test("渲染：六个标题齐全，文件元数据用标签追加", () => {
  const text = renderSummary(sampleDoc(), {
    readFiles: ["src/a.ts"],
    modifiedFiles: ["src/b.ts"],
    commands: ["npm test"],
  });
  for (const heading of [
    "## Goal",
    "## Constraints & Preferences",
    "## Progress",
    "## Key Decisions",
    "## Next Steps",
    "## Critical Context",
  ]) {
    assert.ok(text.includes(heading), `缺少 ${heading}`);
  }
  assert.ok(text.includes("<read-files>") && text.includes("src/a.ts"));
  assert.ok(text.includes("<modified-files>") && text.includes("src/b.ts"));
  assert.ok(text.includes("<commands>") && text.includes("npm test"));
});

await test("校验：渲染结果可以回读，语义一致", () => {
  const expected = sampleDoc();
  const parsed = validateSummary(renderSummaryBody(expected));
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.errors.join("; "));
  if (parsed.ok) {
    assert.equal(parsed.doc.goal, expected.goal);
    assert.deepEqual(parsed.doc.constraints, expected.constraints);
    assert.equal(parsed.doc.decisions[0]?.id, "D1");
  }
});

await test("校验：缺章节 / 标题错 / Goal 为空都会被拒绝", () => {
  const missing = validateSummary("## Goal\n目标\n\n## Progress\n### Done\n- a");
  assert.equal(missing.ok, false);
  const wrongHeading = validateSummary(renderSummaryBody(sampleDoc()).replace("## Key Decisions", "## Decisions"));
  assert.equal(wrongHeading.ok, false);
  const emptyGoal = validateSummary(renderSummaryBody(sampleDoc()).replace("完成上下文压缩模块", ""));
  assert.equal(emptyGoal.ok, false);
});

await test("合并：保留 Goal 历史、Done 追加、决策按 id 去重且支持 resolved", () => {
  const previous = sampleDoc();
  const next: SummaryDoc = {
    ...sampleDoc(),
    goal: "完成上下文压缩并接入 CI",
    done: ["落地摘要校验"],
    decisions: [
      { id: "D1", decision: "摘要结构化", rationale: "防止 prompt 漂移", resolved: true },
      { id: "D2", decision: "降级用代码兜底", rationale: "模型不可靠时也要能继续" },
    ],
  };
  const merged = mergeDocs(previous, next);
  assert.equal(merged.goal, next.goal);
  assert.deepEqual(merged.goalHistory, [previous.goal]);
  assert.deepEqual(merged.done, ["打通权限系统", "落地摘要校验"]);
  assert.deepEqual(merged.decisions.map((item) => item.id), ["D2"]);
});

await test("序列化：工具调用名、参数、结果都保留在摘要素材里", () => {
  const serialized = serializeConversation(longConversation());
  assert.ok(serialized.includes("read_file"));
  assert.ok(serialized.includes("package.json"));
  assert.ok(serialized.includes("[tool result: call_1]"));
});

await test("生成：一次成功则不降级", async () => {
  const raw = renderSummaryBody(sampleDoc());
  const result = await generateSummary(longConversation(), {
    completion: async () => raw,
  });
  assert.equal(result.degraded, false);
  assert.equal(result.doc.goal, sampleDoc().goal);
});

await test("生成：第一次格式错误，修复一次后成功", async () => {
  const raw = renderSummaryBody(sampleDoc());
  let calls = 0;
  const result = await generateSummary(longConversation(), {
    completion: async () => {
      calls += 1;
      return calls === 1 ? "## Goal\n只有目标，缺少其余章节" : raw;
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.degraded, false);
});

await test("生成：修复仍失败时降级为代码兜底摘要", async () => {
  const result = await generateSummary(longConversation(), {
    completion: async () => {
      throw new Error("网络异常");
    },
  });
  assert.equal(result.degraded, true);
  assert.ok(result.doc.goal.length > 0);
  assert.ok(result.degradedReason?.includes("网络异常"));
});

await test("切分：切点落在合法边界，且不会切散工具对", () => {
  const cut = findCutPoint(longConversation(), 50);
  assert.notEqual(cut, null);
  const messages = longConversation();
  assert.notEqual(messages[cut as number].role, "tool");
  assert.ok((cut as number) > 0);
});

await test("切分：历史太短时返回 null，不压缩", () => {
  assert.equal(
    findCutPoint([{ role: "system", content: "s" }, { role: "user", content: "短任务" }], 10000),
    null,
  );
});

await test("compactMessages：生成摘要、保留 system、末尾消息不丢", async () => {
  const messages = longConversation();
  const outcome = await compactMessages(messages, {
    config,
    completion: async () => renderSummaryBody(sampleDoc()),
  });
  assert.notEqual(outcome, null);
  assert.equal(outcome!.messages[0].role, "system");
  assert.ok(outcome!.messages.some((message) => isSummaryMessage(message)));
  assert.equal(outcome!.record.degraded, false);
  assert.ok(outcome!.record.tokensAfter < outcome!.record.tokensBefore);
  assert.ok(outcome!.messages.length < messages.length);
});

await test("degradeMessages：返回降级记录并插入兜底摘要", () => {
  const messages = longConversation();
  const outcome = degradeMessages(messages, { config, completion: async () => null }, "测试降级");
  assert.notEqual(outcome, null);
  assert.equal(outcome!.record.degraded, true);
  assert.ok(outcome!.record.summaryText.includes("## Goal"));
  assert.ok(outcome!.record.summaryText.includes("测试降级"));
  assert.ok(outcome!.messages.some((message) => isSummaryMessage(message)));
});

await test("extractFileOps：读、写、命令分别收集", () => {
  const ops = extractFileOps(longConversation());
  assert.deepEqual(ops.readFiles, ["package.json"]);
  assert.deepEqual(ops.modifiedFiles, []);
  assert.deepEqual(ops.commands, []);
});

console.log(`\n结果：${failures.length === 0 ? "全部通过" : `${failures.length} 项失败`}`);
if (failures.length > 0) {
  console.error("失败项：" + failures.join("、"));
  process.exit(1);
}
