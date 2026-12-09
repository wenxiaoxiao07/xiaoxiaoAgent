import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpManager } from "../src/mcp/manager.js";
import { enabledServers, loadMcpConfig } from "../src/mcp/config.js";
import { createRuntimeToolSet } from "../src/mcp/adaptor.js";
import { permission, type AskOutcome, type ToolMeta } from "../src/permissions.js";

/**
 * MCP 端到端检查：
 * - 配置解析 / 解析失败
 * - stdio 握手、分页 tools/list、list_changed 刷新
 * - 正常调用、isError、超时、连接断开
 * - MCP 工具进入统一 ToolSet 后的权限、截断、兜底
 *
 * 运行：npx tsx scripts/check-mcp.ts
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "mcp-echo-server.mjs");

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

function expectMatch(value: string, pattern: RegExp, message: string): void {
  expect(pattern.test(value), `${message}\n      实际：${value.slice(0, 500)}`);
}

const dir = await mkdtemp(path.join(tmpdir(), "nami-mcp-check-"));
const configPath = path.join(dir, "mcp.json");
const config = {
  version: 1,
  servers: {
    fixture: {
      command: process.execPath,
      args: [fixture],
      connectTimeoutMs: 10_000,
      toolTimeoutMs: 1_000,
      env: { FOO: "bar" },
      tools: {
        echo: { safety: "safe", description: "自定义回显描述" },
        fail: { safety: "confirm" },
        blocked: { safety: "deny" },
        env: { safety: "safe" },
      },
    },
    off: {
      command: process.execPath,
      args: [fixture],
      enabled: false,
    },
  },
};
await writeFile(configPath, JSON.stringify(config), "utf8");
process.env.NAMI_MCP_CONFIG = configPath;
process.env.DEEPSEEK_API_KEY = "should-not-leak-to-mcp-server";

const asked: Array<{ name: string; meta?: ToolMeta; answer: AskOutcome }> = [];
permission.setAsk(async (name, _args, meta) => {
  const outcome: AskOutcome = { answer: "y" };
  asked.push({ name, ...(meta ? { meta } : {}), answer: outcome });
  return outcome;
});

const manager = new McpManager({ log: () => undefined });
await manager.start();

console.log("MCP Client 检查");
console.log(`  配置：${configPath}`);

await check("start() 只连接启用的 Server，失败不影响其他 Server", () => {
  const status = manager.listServers();
  const fixtureStatus = status.find((item) => item.name === "fixture");
  const offStatus = status.find((item) => item.name === "off");
  expect(fixtureStatus?.state === "ready", `fixture 状态应为 ready，实际 ${fixtureStatus?.state}`);
  expect(fixtureStatus?.toolCount === 7, `fixture 应有 7 个工具，实际 ${fixtureStatus?.toolCount}`);
  expect(offStatus?.state === "disabled", `off 状态应为 disabled，实际 ${offStatus?.state}`);
});

await check("工具名统一加 mcp_<server>_ 前缀，描述带来源", () => {
  const echo = manager.findTool("mcp_fixture_echo");
  expect(Boolean(echo), "找不到 mcp_fixture_echo");
  expectMatch(echo!.description, /^\[MCP:fixture\]/, "描述缺少 [MCP:fixture] 前缀");
  expectMatch(echo!.description, /自定义回显描述/, "配置的自定义描述没有生效");
  expect(echo!.safety === "safe", "echo 的 safety 应来自配置为 safe");
  const fail = manager.findTool("mcp_fixture_fail");
  expect(fail?.safety === "confirm", "fail 的 safety 应来自配置为 confirm");
  const blocked = manager.findTool("mcp_fixture_blocked");
  expect(blocked?.safety === "deny", "blocked 的 safety 应来自配置为 deny");
});

await check("tools/list 分页不丢工具", () => {
  const names = manager.listTools().map((tool) => tool.qualifiedName);
  expect(names.includes("mcp_fixture_big"), `分页工具缺失：${names.join(", ")}`);
  expect(names.includes("mcp_fixture_crash"), `分页工具缺失：${names.join(", ")}`);
});

await check("统一 ToolSet：MCP 与内置工具在同一个执行入口", () => {
  const set = createRuntimeToolSet(manager);
  expect(set.hasTool("read_file"), "内置工具没有进入 ToolSet");
  expect(set.hasTool("mcp_fixture_echo"), "MCP 工具没有进入 ToolSet");
  expect(set.describe("mcp_fixture_echo").source === "mcp", "ToolMeta.source 应为 mcp");
  expect(set.describe("mcp_fixture_echo").server === "fixture", "ToolMeta.server 应记录 server");
  expect(set.describe("mcp_fixture_echo").tool === "echo", "ToolMeta.tool 应记录原始工具名");
  expect(set.describe("read_file").source === "builtin", "内置工具 source 应为 builtin");
});

await check("safe 工具自动放行且不弹确认", async () => {
  asked.length = 0;
  const set = createRuntimeToolSet(manager);
  const result = await set.execute("mcp_fixture_echo", { text: "hello" });
  expect(result === "echo:hello", `结果不对：${result}`);
  expect(asked.length === 0, "safe 工具不应触发人工确认");
});

await check("MCP 子进程只拿到白名单环境变量，主进程密钥不泄漏", async () => {
  const set = createRuntimeToolSet(manager);
  const raw = await set.execute("mcp_fixture_env", {});
  const info = JSON.parse(raw) as { foo: string; secret: boolean; path: boolean };
  expect(info.foo === "bar", `配置里显式传入的 env 没生效：${raw}`);
  expect(info.secret === false, "DEEPSEEK_API_KEY 被泄漏给了 MCP Server");
  expect(info.path === true, "PATH 没有透传，MCP Server 可能找不到命令");
});

await check("confirm 工具把 MCP 来源传给确认回调", async () => {
  asked.length = 0;
  const set = createRuntimeToolSet(manager);
  const result = await set.execute("mcp_fixture_big", {});
  expectMatch(result, /输出过长/, "大输出没有被统一截断");
  expect(asked.length === 1, `应确认 1 次，实际 ${asked.length}`);
  expect(asked[0].meta?.source === "mcp", "确认回调没有收到 source=mcp");
  expect(asked[0].meta?.server === "fixture", "确认回调没有收到 server");
});

await check("deny 工具在统一入口被永久禁用，不执行也不确认", async () => {
  asked.length = 0;
  const set = createRuntimeToolSet(manager);
  const result = await set.execute("mcp_fixture_blocked", {});
  expectMatch(result, /被策略禁用/, "deny 工具没有被拦截");
  expect(asked.length === 0, "deny 工具不应弹确认");
});

await check("isError 结果被标注后交还给模型", async () => {
  const set = createRuntimeToolSet(manager);
  permission.setAutoApprove(true);
  try {
    const result = await set.execute("mcp_fixture_fail", {});
    expectMatch(result, /\[MCP 工具返回错误\]\nboom/, `isError 映射不对：${result}`);
  } finally {
    permission.setAutoApprove(false);
  }
});

await check("toolTimeoutMs 生效，超时被 ToolSet 转成字符串错误", async () => {
  const set = createRuntimeToolSet(manager);
  const started = Date.now();
  const result = await set.execute("mcp_fixture_slow", {});
  const elapsed = Date.now() - started;
  expectMatch(result, /工具执行出错.*超时/, `超时错误不对：${result}`);
  expect(elapsed < 3_000, `超时用了 ${elapsed}ms，toolTimeoutMs 没生效`);
});

await check("notifications/tools/list_changed 会刷新工具目录", async () => {
  const set = createRuntimeToolSet(manager);
  expect(!set.hasTool("mcp_fixture_late"), "late 工具不应在刷新前出现");
  const result = await set.execute("mcp_fixture_echo", { text: "notify" });
  expect(result === "notified", `notify 调用结果不对：${result}`);

  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && !manager.findTool("mcp_fixture_late")) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(Boolean(manager.findTool("mcp_fixture_late")), "list_changed 后没有刷新出 late 工具");
});

await check("Server 崩溃后调用返回明确错误，工具目录被清空并进入重连", async () => {
  await manager.callTool("fixture", "crash", {}).catch(() => undefined);
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const current = manager.listServers().find((item) => item.name === "fixture");
    if (current?.state !== "ready") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const after = manager.listServers().find((item) => item.name === "fixture");
  expect(after?.state === "connecting" || after?.state === "error", `崩溃后应进入重连/错误，实际 ${after?.state}`);
  expectMatch(after?.error ?? "", /连接断开/, "崩溃后没有记录断开原因");
  expect(manager.findTool("mcp_fixture_echo") === undefined, "崩溃后工具目录应清空");
  const set = createRuntimeToolSet(manager);
  expect(!set.hasTool("mcp_fixture_echo"), "崩溃后的旧 ToolSet 不应继续暴露 MCP 工具");
});

await check("shutdown() 关闭所有连接", async () => {
  await manager.shutdown();
  const status = manager.listServers();
  expect(status.every((item) => item.state === "closed" || item.state === "disabled"), "shutdown 后仍有 Server 未关闭");
});

process.env.NAMI_MCP_CONFIG = path.join(dir, "missing.json");
const empty = new McpManager({ log: () => undefined });
await empty.start();
await check("配置文件不存在时返回空配置，不报错", () => {
  expect(empty.listServers().length === 0, "空配置不应有 Server");
  expect(empty.getDiagnostics().configError === undefined, "空配置不应报错");
});
await empty.shutdown();

await check("配置错误只影响启动，错误信息可读", async () => {
  const bad = path.join(dir, "bad.json");
  await writeFile(bad, '{ "version": 1, "servers": { "x": { "type": "stdio" } } }', "utf8");
  process.env.NAMI_MCP_CONFIG = bad;
  const broken = new McpManager({ log: () => undefined });
  await broken.start();
  const diagnostics = broken.getDiagnostics();
  expectMatch(diagnostics.configError ?? "", /缺少 command/, "配置错误信息不清晰");
  await broken.shutdown();
});

await check("工作区内的 MCP 配置被拒绝（防止模型自己加 Server）", async () => {
  const inside = path.join(process.cwd(), "mcp-inside-test.json");
  await writeFile(inside, '{ "version": 1, "servers": {} }', "utf8");
  process.env.NAMI_MCP_CONFIG = inside;
  const blocked = new McpManager({ log: () => undefined });
  await blocked.start();
  expectMatch(blocked.getDiagnostics().configError ?? "", /工作区/, "工作区内配置没有被拒绝");
  await blocked.shutdown();
  await rm(inside, { force: true });
});

await check("兼容设计稿的 mcpServers / risk / timeoutMs / tools.allow|deny", async () => {
  const aliasPath = path.join(dir, "alias.json");
  await writeFile(
    aliasPath,
    JSON.stringify({
      version: 1,
      mcpServers: {
        demo: {
          command: process.execPath,
          args: [fixture],
          risk: "safe",
          timeoutMs: 12_000,
          tools: { allow: ["echo", "env"], deny: ["env"] },
        },
      },
    }),
    "utf8",
  );
  const loaded = loadMcpConfig({ ...process.env, NAMI_MCP_CONFIG: aliasPath });
  const demo = enabledServers(loaded.config).find((item) => item.name === "demo");
  expect(Boolean(demo), "mcpServers 别名没有解析出 Server");
  expect(demo!.risk === "safe", `Server risk 没生效：${demo!.risk}`);
  expect(demo!.toolTimeoutMs === 12_000, `timeoutMs 别名没生效：${demo!.toolTimeoutMs}`);
  expect(demo!.allowedTools?.join(",") === "echo,env", `tools.allow 没生效：${demo!.allowedTools}`);
  expect(demo!.deniedTools?.includes("env") === true, `tools.deny 没生效：${demo!.deniedTools}`);
});

await check("streamable-http 能完成握手与 tools/call", async () => {
  const httpServer = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let message: { id?: number; method?: string; params?: { name?: string; arguments?: { text?: string } } };
      try {
        message = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: unknown;
      if (message.method === "initialize") {
        result = {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "http-fixture", version: "1.0.0" },
        };
      } else if (message.method === "tools/list") {
        result = {
          tools: [
            {
              name: "echo",
              description: "HTTP 回显",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
            },
          ],
        };
      } else if (message.method === "tools/call") {
        result = {
          content: [{ type: "text", text: `http:${message.params?.arguments?.text ?? ""}` }],
          isError: false,
        };
      } else {
        result = {};
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "check-session",
      });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;

  const httpConfig = path.join(dir, "http.json");
  await writeFile(
    httpConfig,
    JSON.stringify({
      version: 1,
      servers: {
        remote: {
          type: "streamable-http",
          url: `http://127.0.0.1:${port}/mcp`,
          connectTimeoutMs: 5_000,
        },
      },
    }),
    "utf8",
  );
  process.env.NAMI_MCP_CONFIG = httpConfig;
  const http = new McpManager({ log: () => undefined });
  try {
    await http.start();
    const remote = http.listServers().find((item) => item.name === "remote");
    expect(remote?.state === "ready", `HTTP Server 应 ready，实际 ${remote?.state}: ${remote?.error ?? ""}`);
    expect(remote?.toolCount === 1, `HTTP 工具数不正确：${remote?.toolCount}`);
    const result = await http.callTool("remote", "echo", { text: "http-hi" });
    expect(result.text === "http:http-hi", `HTTP 调用结果不正确：${result.text}`);
  } finally {
    await http.shutdown();
    httpServer.close();
  }
});

delete process.env.DEEPSEEK_API_KEY;
permission.setAsk(undefined);
await rm(dir, { recursive: true, force: true });

console.log(`\n${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
