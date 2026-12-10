import assert from "node:assert/strict";
import {
  DEFAULT_REPEAT_MAX_TIMES,
  DEFAULT_REPEAT_WINDOW_STEPS,
  RepeatGuard,
  callSignature,
} from "../src/agent/repeat.js";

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

function main(): void {
  console.log("重复调用检测（滑动窗口）测试");

  check("默认配置：窗口 8 步、阈值 2 次", () => {
    const guard = new RepeatGuard();
    assert.equal(guard.windowSteps, DEFAULT_REPEAT_WINDOW_STEPS);
    assert.equal(guard.maxTimes, DEFAULT_REPEAT_MAX_TIMES);
    assert.equal(guard.enabled, true);
  });

  check("同一步内连续重复超过阈值被判重复", () => {
    const guard = new RepeatGuard();
    assert.equal(guard.check(SIG, 1).repeated, false);
    assert.equal(guard.check(SIG, 1).repeated, false);
    const third = guard.check(SIG, 1);
    assert.equal(third.repeated, true);
    assert.equal(third.timesInWindow, 2);
  });

  check("核心场景：间隔超过窗口的重复调用不再被误判", () => {
    const guard = new RepeatGuard({ windowSteps: 8, maxTimes: 2 });
    // 第 1、2 次调用后，任务继续推进到第 20 步，再执行同一条命令
    assert.equal(guard.check(SIG, 1).repeated, false);
    assert.equal(guard.check(SIG, 2).repeated, false);
    // 第 20 步距离第 1、2 步都已超出 8 步窗口，应放行
    assert.equal(guard.check(SIG, 20).repeated, false);
    assert.equal(guard.check(SIG, 21).repeated, false);
    // 但第 22 步仍在第 20 步的窗口内，此时窗口内已有 2 次，判重复
    assert.equal(guard.check(SIG, 22).repeated, true);
  });

  check("窗口内的滚动重复（A B A B A）依然被判为死循环", () => {
    const guard = new RepeatGuard({ windowSteps: 8, maxTimes: 2 });
    const a = callSignature("read_file", '{"path":"a.txt"}');
    const b = callSignature("read_file", '{"path":"b.txt"}');
    assert.equal(guard.check(a, 1).repeated, false);
    assert.equal(guard.check(b, 2).repeated, false);
    assert.equal(guard.check(a, 3).repeated, false);
    assert.equal(guard.check(b, 4).repeated, false);
    // 第 5 步的 a：窗口 [1,5] 内已有 a 两次
    assert.equal(guard.check(a, 5).repeated, true);
  });

  check("不同参数的同类调用互不影响", () => {
    const guard = new RepeatGuard();
    const one = callSignature("run_shell", '{"command":"dir"}');
    const two = callSignature("run_shell", '{"command":"git status"}');
    assert.equal(guard.check(one, 1).repeated, false);
    assert.equal(guard.check(two, 2).repeated, false);
    assert.equal(guard.check(one, 3).repeated, false);
    assert.equal(guard.check(two, 4).repeated, false);
  });

  check("不同工具但参数相同的调用互不影响", () => {
    const guard = new RepeatGuard();
    assert.equal(guard.check(callSignature("read_file", '{"path":"a"}'), 1).repeated, false);
    assert.equal(guard.check(callSignature("write_file", '{"path":"a"}'), 2).repeated, false);
    assert.equal(guard.check(callSignature("read_file", '{"path":"a"}'), 3).repeated, false);
  });

  check("窗口外的旧记录被淘汰，数组不会无限增长", () => {
    const guard = new RepeatGuard({ windowSteps: 5, maxTimes: 2 });
    for (let step = 1; step <= 100; step++) {
      guard.check(callSignature("run_shell", `{"command":"echo ${step}"}`), step);
    }
    // 递归访问内部数组长度，确认窗口外记录已释放
    const size = (guard as unknown as { records: unknown[] }).records.length;
    assert.ok(size <= 5, `记录数应不超过窗口大小，实际 ${size}`);
  });

  check("windowSteps <= 0 时关闭检测", () => {
    const guard = new RepeatGuard({ windowSteps: 0 });
    assert.equal(guard.enabled, false);
    for (let i = 0; i < 10; i++) {
      assert.equal(guard.check(SIG, 1).repeated, false);
    }
  });

  check("maxTimes 可调，配置为 3 时第 4 次才拦", () => {
    const guard = new RepeatGuard({ windowSteps: 8, maxTimes: 3 });
    assert.equal(guard.check(SIG, 1).repeated, false);
    assert.equal(guard.check(SIG, 1).repeated, false);
    assert.equal(guard.check(SIG, 1).repeated, false);
    assert.equal(guard.check(SIG, 1).repeated, true);
  });

  check("边界：窗口起点恰好等于 step - windowSteps 的记录被淘汰", () => {
    const guard = new RepeatGuard({ windowSteps: 3, maxTimes: 1 });
    assert.equal(guard.check(SIG, 1).repeated, false);
    // 第 4 步：earliest = 1，第 1 步记录（step <= 1）应被淘汰
    assert.equal(guard.check(SIG, 4).repeated, false);
    // 第 5 步：窗口内仅第 4 步一次，判重复
    assert.equal(guard.check(SIG, 5).repeated, true);
  });

  console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed}/${passed + failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
