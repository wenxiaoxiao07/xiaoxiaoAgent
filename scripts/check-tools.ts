import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { permission } from "../src/permissions.js";
import {
  MAX_OUTPUT_CHARS,
  defineTool,
  execute,
  getSchemas,
  hasTool,
  listTools,
  registerTool,
} from "../src/tools/index.js";

type ToolDef = Parameters<typeof registerTool>[0];
type TestRun = (args: Record<string, unknown>) => Promise<string> | string;
type TestPreflight = (args: Record<string, unknown>) => string | null;

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error(`      ${error instanceof Error ? error.message : String(error)}`);
  }
}

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function expectThrows(fn: () => void, pattern: RegExp): void {
  try {
    fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    expect(pattern.test(message), `抛错信息不匹配：${message}`);
    return;
  }
  throw new Error("预期抛错，但实际没有抛");
}

/** 构造测试用 ToolDef，避免每个用例重复写 schema 样板 */
function makeDef(input: {
  name: string;
  description?: string;
  parameters?: unknown;
  run?: TestRun;
  preflight?: TestPreflight;
}): ToolDef {
  return {
    schema: {
      type: "function",
      function: {
        name: input.name,
        description: input.description ?? "测试工具",
        parameters: input.parameters ?? { type: "object", properties: {} },
      },
    },
    run: input.run ?? (() => "ok"),
    risk: "safe",
    ...(input.preflight ? { preflight: input.preflight } : {}),
  } as unknown as ToolDef;
}

async function main(): Promise<void> {
  console.log("\n== 工具注册表检查 ==\n");

  // ---------- 注册 ----------
  await check("内置工具已注册：read_file / write_file / run_shell", () => {
    for (const name of ["read_file", "write_file", "run_shell"]) {
      expect(hasTool(name), `缺少内置工具 ${name}`);
      expect(listTools().includes(name), `listTools 缺少 ${name}`);
    }
  });

  await check("所有已注册工具的 schema 合法", () => {
    const schemas = getSchemas();
    expect(schemas.length > 0, "getSchemas 不应为空");
    for (const schema of schemas) {
      expect(schema.type === "function", `schema.type 必须是 function：${JSON.stringify(schema)}`);
      const fn = schema.function;
      expect(/^[a-zA-Z0-9_-]{1,64}$/.test(fn.name), `工具名不合法：${fn.name}`);
      expect(typeof fn.description === "string" && fn.description.trim() !== "", `${fn.name} 缺少描述`);
      const parameters = fn.parameters as { type?: unknown } | undefined;
      expect(parameters?.type === "object", `${fn.name} 的 parameters 必须是 object`);
    }
  });

  await check("defineTool 注册后可以查询到", () => {
    defineTool(makeDef({ name: "demo_echo", run: ({ text }) => `echo:${String(text)}` }));
    expect(hasTool("demo_echo"), "hasTool 应返回 true");
    expect(listTools().includes("demo_echo"), "listTools 应包含新工具");
    expect(
      getSchemas().some((schema) => schema.function.name === "demo_echo"),
      "getSchemas 应包含新工具"
    );
  });

  await check("重复注册同名工具会抛错", () => {
    expectThrows(() => registerTool(makeDef({ name: "demo_echo" })), /重复/);
  });

  await check("非法工具名会抛错", () => {
    expectThrows(() => registerTool(makeDef({ name: "bad name!" })), /不合法/);
  });

  await check("缺少 description 会抛错", () => {
    expectThrows(() => registerTool(makeDef({ name: "demo_nodesc", description: "" })), /description/);
  });

  await check("parameters 不是 object schema 会抛错", () => {
    expectThrows(
      () => registerTool(makeDef({ name: "demo_badparams", parameters: { type: "string" } })),
      /parameters/
    );
  });

  await check("schema.type 不是 function 会抛错", () => {
    const bad = {
      schema: {
        type: "not_function",
        function: { name: "demo_badtype", description: "x", parameters: { type: "object" } },
      },
      run: () => "ok",
    } as unknown as ToolDef;
    expectThrows(() => registerTool(bad), /function/);
  });

  // ---------- 调用 ----------
  await check("调用注册的工具：同步返回", async () => {
    const output = await execute("demo_echo", { text: "hi" });
    expect(output === "echo:hi", `实际输出：${output}`);
  });

  await check("调用注册的工具：异步返回", async () => {
    defineTool(
      makeDef({
        name: "demo_async",
        run: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return "async-ok";
        },
      })
    );
    const output = await execute("demo_async", {});
    expect(output === "async-ok", `实际输出：${output}`);
  });

  await check("未知工具返回可用工具列表，不抛错", async () => {
    const output = await execute("demo_missing", {});
    expect(output.includes("未知工具"), `实际输出：${output}`);
    expect(output.includes("demo_echo"), "应列出可用工具");
  });

  await check("arguments 不是对象时返回参数错误", async () => {
    const output = await execute("demo_echo", "not-an-object");
    expect(output.includes("参数错误"), `实际输出：${output}`);
  });

  await check("工具 run 同步抛错被兜住", async () => {
    defineTool(
      makeDef({
        name: "demo_boom",
        run: () => {
          throw new Error("炸了");
        },
      })
    );
    const output = await execute("demo_boom", {});
    expect(output === "工具执行出错：炸了", `实际输出：${output}`);
  });

  await check("工具 run 异步 reject 被兜住", async () => {
    defineTool(
      makeDef({
        name: "demo_reject",
        run: async () => {
          throw new Error("异步炸了");
        },
      })
    );
    const output = await execute("demo_reject", {});
    expect(output === "工具执行出错：异步炸了", `实际输出：${output}`);
  });

  await check("preflight 拦截后不执行 run", async () => {
    let calls = 0;
    defineTool(
      makeDef({
        name: "demo_guard",
        run: () => {
          calls++;
          return "不应该执行";
        },
        preflight: () => "请改用 read_file",
      })
    );
    const output = await execute("demo_guard", {});
    expect(output === "请改用 read_file", `实际输出：${output}`);
    expect(calls === 0, "run 不应该被调用");
  });

  await check("preflight 自己抛错也被兜住", async () => {
    defineTool(
      makeDef({
        name: "demo_preflight_boom",
        preflight: () => {
          throw new Error("前置检查炸了");
        },
      })
    );
    const output = await execute("demo_preflight_boom", {});
    expect(output === "工具执行出错：前置检查炸了", `实际输出：${output}`);
  });

  await check("超长输出会被截断并保留头尾", async () => {
    defineTool(makeDef({ name: "demo_long", run: () => "x".repeat(MAX_OUTPUT_CHARS + 500) }));
    const output = await execute("demo_long", {});
    expect(output.includes("[...输出过长"), "应包含截断标记");
    expect(output.length > MAX_OUTPUT_CHARS, "截断后仍应保留头尾内容");
  });

  // ---------- 内置工具实测 ----------
  await check("read_file 读取真实文件", async () => {
    const output = await execute("read_file", { path: "package.json" });
    expect(output.includes("nami-agent-ts"), "应读到项目名");
  });

  await check("read_file 读不存在的文件时返回错误而不是抛错", async () => {
    const output = await execute("read_file", { path: "no-such-file.xyz" });
    expect(output.includes("读取失败"), `实际输出：${output}`);
  });

  await check("read_file 拒绝工作区外路径", async () => {
    const output = await execute("read_file", { path: "../../outside.txt" });
    expect(output.includes("禁止访问"), `实际输出：${output}`);
  });

  await check("write_file 经确认后写入，并能被 read_file 读回", async () => {
    permission.setAsk(async () => ({ answer: "y" }));
    try {
      const output = await execute("write_file", {
        path: ".tools-test/out.txt",
        content: "工具测试内容",
      });
      expect(output.includes("已写入"), `实际输出：${output}`);

      const onDisk = await readFile(join(process.cwd(), ".tools-test", "out.txt"), "utf8");
      expect(onDisk === "工具测试内容", `磁盘内容不一致：${onDisk}`);

      const readBack = await execute("read_file", { path: ".tools-test/out.txt" });
      expect(readBack === "工具测试内容", `读回不一致：${readBack}`);
    } finally {
      permission.setAsk(undefined);
      permission.reset();
      await rm(join(process.cwd(), ".tools-test"), { recursive: true, force: true });
    }
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败\n`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
