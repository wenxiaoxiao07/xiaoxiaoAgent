import assert from "node:assert/strict";
import {
  DEFAULT_REPEAT_MAX_TIMES,
  DEFAULT_REPEAT_WINDOW_STEPS,
  RepeatGuard,
  callSignature,
  formatRepeatBlocked,
  resultDigest,
} from "../src/agent/repeat.js";
import { ToolSet } from "../src/registry.js";
import { mutatesWorkspace, runShellTool } from "../src/tools/shell.js";
import { writeFileTool } from "../src/tools/write.js";
import { toolStatusFromResult } from "../src/web/timeline.js";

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

const SIG = callSignature("run_shell", '{"command":"npm run check:mcp"}');

/** 模拟 runLoop：只在没有命中重复且确实执行后记录。 */
function run(
  guard: RepeatGuard,
  signature: string,
  step: number,
  text = `result-${step}`,
  digest = resultDigest(text),
): ReturnType<RepeatGuard["inspect"]> {
  const result = guard.inspect(signature, step);
  if (!result.repeated) guard.record(signature, step, digest, text);
  return result;
}

/** 模拟 runLoop 的完整一步：检查 → 执行 → 记录 → 判断是否有进展。 */
function step(
  guard: RepeatGuard,
  tools: ToolSet,
  name: string,
  args: Record<string, unknown>,
  stepNo: number,
  text: string,
): ReturnType<RepeatGuard["inspect"]> {
  const signature = callSignature(name, JSON.stringify(args));
  const result = guard.inspect(signature, stepNo);
  if (result.repeated) return result;
  guard.record(signature, stepNo, resultDigest(text), text);
  if (tools.isProgressTool(name, args)) guard.markMutation(stepNo, signature);
  return result;
}

function main(): void {
  console.log("重复调用检测（状态未变 + 结果相同）测试");

  check("默认配置：窗口 13 步、连续相同结果 3 次", () => {
    const guard = new RepeatGuard();
    assert.equal(guard.windowSteps, DEFAULT_REPEAT_WINDOW_STEPS);
    assert.equal(guard.maxTimes, DEFAULT_REPEAT_MAX_TIMES);
    assert.equal(guard.windowSteps, 13);
    assert.equal(guard.maxTimes, 3);
    assert.equal(guard.enabled, true);
  });

  check("R1：同一调用连续两次，中间无写入则第二次直接拦", () => {
    const guard = new RepeatGuard();
    const first = run(guard, SIG, 1, "first-result");
    assert.equal(first.repeated, false);
    const second = run(guard, SIG, 2, "second-result");
    assert.equal(second.repeated, true);
    assert.equal(second.reason, "no-progress");
    assert.equal(second.timesInWindow, 1);
    assert.equal(second.replay, "first-result");
    assert.equal(second.replayStep, 1);
    const message = formatRepeatBlocked(second, guard.windowSteps, 2);
    assert.ok(message.includes("工作区没有任何变化"));
    assert.ok(message.includes("[第 1 步的相同结果]"));
  });

  check("R1 放行：写文件成功后同一命令可以重新执行", () => {
    const guard = new RepeatGuard({ windowSteps: 13, maxTimes: 3 });
    assert.equal(run(guard, SIG, 1, "old-result").repeated, false);

    const write = callSignature("write_file", '{"path":"a.txt","content":"v2"}');
    assert.equal(run(guard, write, 2, "已写入 a.txt").repeated, false);
    guard.markMutation(2, write);

    const afterWrite = run(guard, SIG, 3, "new-result");
    assert.equal(afterWrite.repeated, false);
    assert.equal(afterWrite.timesInWindow, 0);
  });

  check("R2：中间有写入但结果三次相同，第四次按相同结果拦", () => {
    const guard = new RepeatGuard({ windowSteps: 13, maxTimes: 3 });
    for (const stepNo of [1, 2, 3]) {
      assert.equal(run(guard, SIG, stepNo, "same-result").repeated, false);
      guard.markMutation(stepNo, SIG);
    }
    const fourth = run(guard, SIG, 4, "same-result");
    assert.equal(fourth.repeated, true);
    assert.equal(fourth.reason, "same-result");
    assert.equal(fourth.timesInWindow, 3);
    assert.equal(fourth.replay, "same-result");
    assert.equal(fourth.replayStep, 3);

    const message = formatRepeatBlocked(fourth, guard.windowSteps, 4);
    assert.ok(message.startsWith("重复调用已跳过："));
    assert.ok(message.includes("[第 3 步的相同结果]"));
    assert.ok(message.includes("same-result"));
  });

  check("R2 不误杀：结果每次不同时连续 5 次都放行", () => {
    const guard = new RepeatGuard({ windowSteps: 13, maxTimes: 3 });
    const results = ["fail-1", "fail-2", "fail-3", "pass", "pass-again"];
    for (let index = 0; index < results.length; index += 1) {
      const stepNo = index + 1;
      assert.equal(run(guard, SIG, stepNo, results[index]!).repeated, false);
      guard.markMutation(stepNo, SIG);
    }
  });

  check("增量写入不误杀：同一文件写 5 次不同内容全部放行", () => {
    const guard = new RepeatGuard({ windowSteps: 13, maxTimes: 3 });
    for (let index = 1; index <= 5; index += 1) {
      const write = callSignature(
        "write_file",
        `{"path":"a.txt","content":"version-${index}"}`,
      );
      assert.equal(run(guard, write, index, `已写入 version-${index}`).repeated, false);
      guard.markMutation(index, write);
    }
  });

  check("回放：结果文本截取前 1200 字符，文案带上次步骤", () => {
    const guard = new RepeatGuard();
    const longText = "A".repeat(1500);
    assert.equal(run(guard, SIG, 7, longText).repeated, false);

    const blocked = guard.inspect(SIG, 8);
    assert.equal(blocked.repeated, true);
    assert.equal(blocked.reason, "no-progress");
    assert.equal(blocked.replay, longText.slice(0, 1200));
    assert.equal(blocked.replayStep, 7);

    const message = formatRepeatBlocked(blocked, guard.windowSteps, 8);
    assert.ok(message.includes("[第 7 步的相同结果]"));
    assert.ok(message.includes(longText.slice(0, 1200)));
  });

  check("签名规范化：参数 key 顺序不同得到同一签名", () => {
    const a = callSignature("read_file", '{"a":1,"b":2}');
    const b = callSignature("read_file", '{"b":2,"a":1}');
    assert.equal(a, b);

    const nestedA = callSignature("x", '{"outer":{"a":1,"b":2}}');
    const nestedB = callSignature("x", '{"outer":{"b":2,"a":1}}');
    assert.equal(nestedA, nestedB);
    assert.equal(callSignature("x", "not-json"), "x:not-json");
  });

  check("摘要稳定：相同文本摘要相等，不同文本摘要不同", () => {
    const first = resultDigest("same text");
    const second = resultDigest("same text");
    assert.equal(first, second);
    assert.equal(first.length, 40);
    assert.notEqual(first, resultDigest("same text!"));
  });

  check("inspect 不写入历史，未执行的调用不会占用窗口", () => {
    const guard = new RepeatGuard({ windowSteps: 10, maxTimes: 1 });
    for (let i = 0; i < 5; i++) {
      assert.equal(guard.inspect(SIG, 1).repeated, false);
    }
    assert.equal(guard.size, 0);

    guard.record(SIG, 1, resultDigest("observed"), "observed");
    const after = guard.inspect(SIG, 2);
    assert.equal(after.repeated, true);
    assert.equal(after.reason, "no-progress");
    assert.equal(after.timesInWindow, 1);
  });

  check("窗口内不同签名的调用互不影响", () => {
    const guard = new RepeatGuard({ windowSteps: 8, maxTimes: 2 });
    const a = callSignature("read_file", '{"path":"a.txt"}');
    const b = callSignature("read_file", '{"path":"b.txt"}');
    assert.equal(run(guard, a, 1, "a").repeated, false);
    assert.equal(run(guard, b, 2, "b").repeated, false);
    assert.equal(run(guard, a, 3, "a").repeated, true);
    assert.equal(run(guard, b, 4, "b").repeated, true);
  });

  check("不同工具但参数相同的调用互不影响", () => {
    const guard = new RepeatGuard();
    assert.equal(run(guard, callSignature("read_file", '{"path":"a"}'), 1, "read").repeated, false);
    assert.equal(run(guard, callSignature("write_file", '{"path":"a"}'), 2, "write").repeated, false);
    assert.equal(run(guard, callSignature("read_file", '{"path":"a"}'), 3, "read2").repeated, true);
    assert.equal(run(guard, callSignature("read_file", '{"path":"a"}'), 4, "read3").repeated, true);
  });

  check("窗口外的旧记录被淘汰，数组不会无限增长", () => {
    const guard = new RepeatGuard({ windowSteps: 5, maxTimes: 2 });
    for (let stepNo = 1; stepNo <= 100; stepNo++) {
      run(guard, callSignature("run_shell", `{"command":"echo ${stepNo}"}`), stepNo, `out-${stepNo}`);
    }
    assert.ok(guard.size <= 5, `记录数应不超过窗口大小，实际 ${guard.size}`);
  });

  check("windowSteps <= 0 时关闭检测", () => {
    const guard = new RepeatGuard({ windowSteps: 0 });
    assert.equal(guard.enabled, false);
    for (let i = 0; i < 10; i++) {
      assert.equal(guard.inspect(SIG, 1).repeated, false);
      guard.record(SIG, 1, resultDigest("x"), "x");
    }
    assert.equal(guard.size, 0);
  });

  check("maxTimes 可调，配置为 2 时第 3 次相同结果才拦", () => {
    const guard = new RepeatGuard({ windowSteps: 10, maxTimes: 2 });
    assert.equal(run(guard, SIG, 1, "same").repeated, false);
    guard.markMutation(1, SIG);
    assert.equal(run(guard, SIG, 2, "same").repeated, false);
    guard.markMutation(2, SIG);

    const third = run(guard, SIG, 3, "same");
    assert.equal(third.repeated, true);
    assert.equal(third.reason, "same-result");
    assert.equal(third.timesInWindow, 2);
  });

  check("边界：窗口起点恰好等于 step - windowSteps 的记录被淘汰", () => {
    const guard = new RepeatGuard({ windowSteps: 3, maxTimes: 1 });
    assert.equal(run(guard, SIG, 1, "one").repeated, false);
    // 第 4 步：earliest = 1，第 1 步记录（step <= 1）应被淘汰
    const atFour = run(guard, SIG, 4, "two");
    assert.equal(atFour.repeated, false);
    assert.equal(atFour.timesInWindow, 0);
    // 第 5 步：第 4 步记录仍在窗口内，且中间无写入，R1 命中
    assert.equal(guard.inspect(SIG, 5).reason, "no-progress");
  });

  check("写文件被标记为有进展的工具", () => {
    const tools = new ToolSet();
    tools.register(writeFileTool);
    tools.register(runShellTool);
    assert.equal(tools.isProgressTool("write_file"), true);
  });

  check("写操作识别：重定向、文件命令、git 写操作、包安装都算改动工作区", () => {
    const writeCommands = [
      "echo x > a.txt",
      "echo x >> a.txt",
      "echo x 1> out.txt",
      "echo x 2> err.txt",
      "echo x &> out.txt",
      "echo x >nul.txt",
      "dir > out.txt",
      "copy a.txt b.txt",
      "move a.txt b.txt",
      "del a.txt",
      "mkdir .tmp",
      "rm a.txt",
      "cp a.txt b.txt",
      "mv a.txt b.txt",
      "sed -i s/a/b/ a.txt",
      "git add src/agent/loop.ts",
      "git -C . add src/agent/loop.ts",
      "git commit -m \"feat: x\"",
      "git checkout -- a.txt",
      "git reset --hard",
      "npm install",
      "npm i -D typescript",
      "pnpm add openai",
      "yarn add openai",
      "npm run web:build",
      "npm run --silent web:build",
      "npm run web:install",
      "npx prettier --write src/agent.ts",
      "npm exec prettier --write src/agent.ts",
      "pnpm dlx prettier --write src/agent.ts",
    ];
    for (const command of writeCommands) {
      assert.equal(mutatesWorkspace(command), true, `应判定为写操作：${command}`);
    }
  });

  check("只读命令不被误判为写操作", () => {
    const readCommands = [
      "dir",
      "dir /s /b src",
      "npm run check:tools",
      "npx tsc --noEmit",
      "git status",
      "git log -n 5",
      "git log --grep=copy",
      "git diff --stat",
      "findstr /N /C:x src\\agent.ts",
      "findstr /C:\"copy\" src\\agent.ts",
      "type README.md",
      "cat README.md",
      "node --version",
      "node -e \"console.log(1 > 0)\"",
      "echo \"a > b\"",
      "echo x 2>&1",
      "echo x > /dev/null",
      "dir > nul",
      "echo x 2>nul",
      "if exist a.txt (echo yes) else (echo no)",
    ];
    for (const command of readCommands) {
      assert.equal(mutatesWorkspace(command), false, `不应判定为写操作：${command}`);
    }
  });

  check("缺口修复：run_shell 写文件后，验证命令不再被当成没有进展", () => {
    const tools = new ToolSet();
    tools.register(writeFileTool);
    tools.register(runShellTool);
    const guard = new RepeatGuard();

    const verify = { command: "npm run check:tools" };
    assert.equal(step(guard, tools, "run_shell", verify, 1, "18 项通过").repeated, false);
    // 用 run_shell 改文件（旧实现这里不会标记为有进展）
    assert.equal(
      step(guard, tools, "run_shell", { command: "echo x > a.txt" }, 2, "(无输出)").repeated,
      false,
    );
    // 再跑同一个验证命令，应当放行
    const after = step(guard, tools, "run_shell", verify, 3, "18 项通过");
    assert.equal(after.repeated, false, "写文件后重跑验证不应被拦");
  });

  check("没有写入时，验证命令重复仍会被 R1 拦住", () => {
    const tools = new ToolSet();
    tools.register(writeFileTool);
    tools.register(runShellTool);
    const guard = new RepeatGuard();

    const verify = { command: "npm run check:tools" };
    assert.equal(step(guard, tools, "run_shell", verify, 1, "18 项通过").repeated, false);
    // 只读命令不推进水位
    assert.equal(step(guard, tools, "run_shell", { command: "dir" }, 2, "文件列表").repeated, false);
    const third = step(guard, tools, "run_shell", verify, 3, "18 项通过");
    assert.equal(third.repeated, true);
    assert.equal(third.reason, "no-progress");
  });

  check("execution status：执行轨迹把重复调用显示为 blocked", () => {
    assert.equal(
      toolStatusFromResult(
        "重复调用已跳过：上次执行之后工作区没有任何变化，再执行结果只会相同。",
      ),
      "blocked",
    );
  });

  console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed}/${passed + failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
