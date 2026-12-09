#!/usr/bin/env node
/**
 * 测试用的最小 MCP Server（stdio JSON-RPC），故意覆盖各种边界：
 * - tools/list 分页（第一页 4 个，第二页 1 个）
 * - 成功 / isError / 超时 / 崩溃 / 大输出
 * - 调用后发 notifications/tools/list_changed，动态多出一个工具
 * - stderr 与 logging 通知
 */
import { createInterface } from "node:readline";

const TOOLS = [
  {
    name: "echo",
    description: "回显文本",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
  {
    name: "fail",
    description: "总是返回 isError",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "slow",
    description: "两秒后才返回，用来测试超时",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "big",
    description: "返回超长文本",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "crash",
    description: "让进程退出，用来测试连接断开",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "blocked",
    description: "测试 deny 策略",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "env",
    description: "返回关键环境变量是否可见",
    inputSchema: { type: "object", properties: {} },
  },
];

const LATE_TOOL = {
  name: "late",
  description: "list_changed 之后才出现的工具",
  inputSchema: { type: "object", properties: {} },
};

let lateAdded = false;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }

  const { id, method, params } = message;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: { listChanged: true }, logging: {} },
      serverInfo: { name: "fixture", version: "1.0.0" },
    });
    return;
  }
  if (method === "notifications/initialized") {
    process.stderr.write("fixture ready\n");
    send({
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { level: "info", data: "fixture initialized" },
    });
    return;
  }
  if (method === "tools/list") {
    const cursor = params?.cursor;
    if (cursor === "page-2") {
      reply(id, { tools: lateAdded ? [...TOOLS.slice(2), LATE_TOOL] : TOOLS.slice(2) });
    } else {
      reply(id, {
        tools: TOOLS.slice(0, 2),
        nextCursor: "page-2",
      });
    }
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === "echo") {
      if (args.text === "notify") {
        lateAdded = true;
        reply(id, { content: [{ type: "text", text: "notified" }] });
        send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      } else {
        reply(id, { content: [{ type: "text", text: `echo:${args.text ?? ""}` }] });
      }
      return;
    }
    if (name === "fail") {
      reply(id, { content: [{ type: "text", text: "boom" }], isError: true });
      return;
    }
    if (name === "slow") {
      setTimeout(() => reply(id, { content: [{ type: "text", text: "late" }] }), 2500);
      return;
    }
    if (name === "big") {
      reply(id, { content: [{ type: "text", text: "x".repeat(40_000) }] });
      return;
    }
    if (name === "late") {
      reply(id, { content: [{ type: "text", text: "late-ok" }] });
      return;
    }
    if (name === "env") {
      reply(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              foo: process.env.FOO ?? "",
              secret: Boolean(process.env.DEEPSEEK_API_KEY),
              path: Boolean(process.env.PATH ?? process.env.Path),
            }),
          },
        ],
      });
      return;
    }
    if (name === "crash") {
      process.stderr.write("crashing on purpose\n");
      process.exit(1);
    }
    fail(id, -32602, `unknown tool: ${name}`);
    return;
  }
  if (method === "ping") {
    reply(id, {});
    return;
  }
  if (id !== undefined) fail(id, -32601, `method not found: ${method}`);
});
