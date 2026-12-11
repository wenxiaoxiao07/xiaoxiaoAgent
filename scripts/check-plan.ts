import assert from "node:assert/strict";
import { PermissionManager } from "../src/permissions.js";
import {
  PlanController,
  buildExecutionPrompt,
  buildPlanModePrompt,
  createPlanToolSet,
  createPlanTools,
  type Plan,
  type PlanStepInput,
  type PlanUpdateInput,
} from "../src/plan/index.js";
import type { SessionEvent, SessionEventSink, SessionPayload } from "../src/session/types.js";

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

function makeSink(): { sink: SessionEventSink; events: SessionPayload[] } {
  const events: SessionPayload[] = [];
  let seq = 0;
  const sink: SessionEventSink = {
    get lastSeq() {
      return seq;
    },
    append(payload: SessionPayload): SessionEvent {
      seq += 1;
      events.push(payload);
      return { ...payload, v: 1, seq, ts: new Date().toISOString() } as SessionEvent;
    },
    close() {},
  };
  return { sink, events };
}

function step(overrides: Partial<PlanStepInput> = {}): PlanStepInput {
  return {
    id: "s1",
    title: "调查入口",
    files: ["src/agent/loop.ts"],
    acceptance: "列出 loop 的退出条件",
    ...overrides,
  };
}

function draft(
  controller: PlanController,
  steps: PlanStepInput[] = [step()],
  extra: Partial<PlanUpdateInput> = {},
): string {
  return controller.update(
    {
      planId: "plan_test",
      goal: "验证 Plan Mode 状态机",
      assumptions: ["使用内存 sink"],
      steps,
      ...extra,
    },
    "draft",
  );
}

function ok(result: string): Record<string, unknown> {
  const parsed = JSON.parse(result) as Record<string, unknown>;
  assert.equal(parsed.ok, true, result);
  return parsed;
}

function approvedController(
  steps: PlanStepInput[] = [step()],
): { controller: PlanController; events: SessionPayload[] } {
  const { sink, events } = makeSink();
  const controller = new PlanController(sink, "session-test");
  ok(draft(controller, steps));
  controller.submit(1);
  assert.equal(controller.current?.status, "submitted");
  assert.equal(controller.approve("plan_test", controller.current?.revision ?? -1), "approved");
  assert.equal(controller.startExecution(), "executing");
  return { controller, events };
}

function main(): void {
  console.log("Plan Mode 状态机与工具测试");

  check("新建计划：revision=1、draft、写入 plan_snapshot", () => {
    const { sink, events } = makeSink();
    const controller = new PlanController(sink, "session-test");
    const result = ok(draft(controller));
    assert.equal(result.revision, 1);
    assert.equal(controller.current?.status, "draft");
    assert.equal(controller.current?.goal, "验证 Plan Mode 状态机");
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "plan_snapshot");
  });

  check("draft：expectedRevision 过期时拒绝覆盖", () => {
    const { sink } = makeSink();
    const controller = new PlanController(sink, "session-test");
    ok(draft(controller));
    const result = draft(controller, [step({ title: "更新" })], { expectedRevision: 0 });
    assert.match(result, /expectedRevision/);
    assert.equal(controller.current?.revision, 1);
  });

  check("draft：提交前不允许 in_progress", () => {
    const { sink } = makeSink();
    const controller = new PlanController(sink, "session-test");
    const result = draft(controller, [step({ status: "in_progress" })]);
    assert.match(result, /提交审批前不能有 in_progress/);
    assert.equal(controller.current, undefined);
  });

  check("submit_plan：没有计划时返回中文错误", () => {
    const { sink } = makeSink();
    const controller = new PlanController(sink, "session-test");
    assert.match(controller.submit(), /还没有计划/);
  });

  check("submit_plan：成功进入 submitted 并递增 revision", () => {
    const { sink, events } = makeSink();
    const controller = new PlanController(sink, "session-test");
    ok(draft(controller));
    assert.match(controller.submit(1), /等待用户确认/);
    assert.equal(controller.current?.status, "submitted");
    assert.equal(controller.current?.revision, 2);
    assert.equal(events.at(-1)?.type, "plan_snapshot");
  });

  check("approve：planId 不匹配或 revision 过期都拒绝", () => {
    const { sink } = makeSink();
    const controller = new PlanController(sink, "session-test");
    ok(draft(controller));
    controller.submit(1);
    assert.match(controller.approve("plan_other", 2), /计划 ID 不匹配/);
    assert.match(controller.approve("plan_test", 1), /版本已变化/);
    assert.equal(controller.current?.status, "submitted");
  });

  check("approve：成功写入 plan_decision 并进入 approved", () => {
    const { sink, events } = makeSink();
    const controller = new PlanController(sink, "session-test");
    ok(draft(controller));
    controller.submit(1);
    assert.equal(controller.approve("plan_test", 2), "approved");
    assert.equal(controller.current?.status, "approved");
    assert.equal(events.at(-1)?.type, "plan_decision");
    assert.equal((events.at(-1) as { decision?: string }).decision, "approved");
  });

  check("startExecution：只有 approved 可以开始执行", () => {
    const { sink } = makeSink();
    const controller = new PlanController(sink, "session-test");
    ok(draft(controller));
    assert.match(controller.startExecution(), /不能开始执行/);
    controller.submit(1);
    controller.approve("plan_test", 2);
    assert.equal(controller.startExecution(), "executing");
    assert.equal(controller.current?.status, "executing");
  });

  check("执行阶段：reject 不允许在 executing 状态执行", () => {
    const { controller } = approvedController();
    assert.match(controller.reject("plan_test", controller.current?.revision ?? -1), /不能拒绝/);
    assert.equal(controller.current?.status, "executing");
  });

  check("执行阶段：不能修改标题/验收/文件/命令/依赖/风险", () => {
    const { controller } = approvedController();
    const before = controller.current?.revision;
    const current = controller.current as Plan;
    const result = controller.update(
      {
        steps: [{ ...current.steps[0], title: "偷改标题" }],
      },
      "execute",
    );
    assert.match(result, /不能修改步骤 s1/);
    assert.equal(controller.current?.revision, before);
  });

  check("执行阶段：不能增删步骤", () => {
    const { controller } = approvedController();
    const current = controller.current as Plan;
    assert.match(controller.update({ steps: [] }, "execute"), /不能增删步骤|至少需要一个步骤/);
    assert.match(
      controller.update({ steps: [...current.steps, step({ id: "s2" })] }, "execute"),
      /不能增删步骤/,
    );
  });

  check("执行阶段：同一时间只允许一个 in_progress", () => {
    const { controller } = approvedController([
      step(),
      step({ id: "s2", title: "第二步" }),
    ]);
    const current = controller.current as Plan;
    const result = controller.update(
      {
        steps: [
          { ...current.steps[0], status: "in_progress" },
          { ...current.steps[1], status: "in_progress" },
        ],
      },
      "execute",
    );
    assert.match(result, /只能有一个 in_progress/);
  });

  check("执行阶段：completed 必须有 evidence", () => {
    const { controller } = approvedController();
    const current = controller.current as Plan;
    const result = controller.update(
      { steps: [{ ...current.steps[0], status: "completed" }] },
      "execute",
    );
    assert.match(result, /缺少 evidence/);
  });

  check("执行阶段：failed 必须写 failureReason", () => {
    const { controller } = approvedController();
    const current = controller.current as Plan;
    const result = controller.update(
      { steps: [{ ...current.steps[0], status: "failed" }] },
      "execute",
    );
    assert.match(result, /缺少 failureReason/);
  });

  check("执行阶段：blocked 必须写 blockedReason", () => {
    const { controller } = approvedController();
    const current = controller.current as Plan;
    const result = controller.update(
      { steps: [{ ...current.steps[0], status: "blocked" }] },
      "execute",
    );
    assert.match(result, /缺少 blockedReason/);
  });

  check("执行阶段：完成全部步骤后计划自动 completed", () => {
    const { controller } = approvedController();
    const current = controller.current as Plan;
    ok(
      controller.update(
        {
          steps: [
            {
              ...current.steps[0],
              status: "completed",
              evidence: ["npm run check:plan 通过"],
            },
          ],
        },
        "execute",
      ),
    );
    assert.equal(controller.current?.status, "completed");
    assert.equal(controller.current?.steps[0].status, "completed");
    assert.equal(controller.current?.steps[0].completedAt !== undefined, true);
  });

  check("校验：依赖不存在、自依赖、id 重复都会拒绝", () => {
    const { sink } = makeSink();
    const controller = new PlanController(sink, "session-test");
    assert.match(
      draft(controller, [step({ dependsOn: ["missing"] })]),
      /依赖不存在的步骤/,
    );
    assert.match(draft(controller, [step({ dependsOn: ["s1"] })]), /不能依赖自己/);
    assert.match(
      draft(controller, [step(), step({ id: "s1" })]),
      /id 重复/,
    );
  });

  check("request_replan：只有 executing 可用，回到 draft 并保留 parentPlanId", () => {
    const { controller } = approvedController();
    assert.match(controller.requestReplan("需要新增一步"), /已切换到重规划/);
    assert.equal(controller.current?.status, "draft");
    assert.equal(controller.current?.parentPlanId, "plan_test");
    assert.match(controller.requestReplan("再次"), /只有执行阶段可以重规划/);
  });

  check("规划阶段工具集：只注册 read_file/list_dir/update_plan/submit_plan", () => {
    const { sink } = makeSink();
    const controller = new PlanController(sink, "session-test");
    const permission = new PermissionManager({ workspace: process.cwd(), autoApprove: true });
    const set = createPlanToolSet(permission, controller);
    assert.deepEqual(set.listTools().sort(), [
      "list_dir",
      "read_file",
      "submit_plan",
      "update_plan",
    ]);
    for (const forbidden of ["write_file", "run_shell", "delegate_task"]) {
      assert.equal(set.get(forbidden), undefined);
    }
  });

  check("计划工具元数据：readOnly/safe，submit_plan 结束本轮", () => {
    const { sink } = makeSink();
    const controller = new PlanController(sink, "session-test");
    const tools = createPlanTools(controller, "draft");
    const update = tools.find((tool) => tool.schema.function.name === "update_plan");
    const submit = tools.find((tool) => tool.schema.function.name === "submit_plan");
    assert.equal(update?.readOnly, true);
    assert.equal(update?.risk, "safe");
    assert.equal(submit?.endsRun, true);
    assert.equal(tools.some((tool) => tool.schema.function.name === "request_replan"), false);
  });

  check("执行阶段工具集：包含 update_plan 与 request_replan，不包含 write_file", () => {
    const { sink } = makeSink();
    const controller = new PlanController(sink, "session-test");
    const tools = createPlanTools(controller, "execute");
    const names = tools.map((tool) => tool.schema.function.name);
    assert.deepEqual(names, ["update_plan", "request_replan"]);
  });

  check("prompt：规划阶段明确只读与 submit 后停止", () => {
    const prompt = buildPlanModePrompt("BASE");
    assert.match(prompt, /只读规划阶段/);
    assert.match(prompt, /工具集中没有 shell/);
    assert.match(prompt, /submit_plan 并立即停止/);
  });

  check("prompt：执行阶段包含已批准计划的目标、步骤与验收", () => {
    const { controller } = approvedController();
    const prompt = buildExecutionPrompt("BASE", controller.current as Plan);
    assert.match(prompt, /已批准计划的执行阶段/);
    assert.match(prompt, /验证 Plan Mode 状态机/);
    assert.match(prompt, /列出 loop 的退出条件/);
    assert.match(prompt, /不得修改已批准步骤/);
  });

  console.log(`\n结果：${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
}

main();
