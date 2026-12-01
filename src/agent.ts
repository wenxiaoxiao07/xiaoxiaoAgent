import OpenAI from "openai";
import { TOOLS } from "./schemas.js";
import { TOOL_FUNCS } from "./tools.js";

const client = new OpenAI({
  apiKey: process.env.API_KEY,
  baseURL: process.env.BASE_URL ?? "https://api.deepseek.com",
});

const MODEL = process.env.MODEL ?? "deepseek-chat";
const MAX_STEPS = 20;

const SYSTEM = `你是一个能操作本地文件和命令行的编程助手。
但是仅限于当前目录下，不要离开本项目目录进行修改文件，
需要时调用工具，完成任务后直接用文字总结，不要再调用工具。`;

export async function run(task: string): Promise<void> {
  const messages: OpenAI.ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM },
    { role: "user", content: task },
  ];

  for (let step = 1; step <= MAX_STEPS; step++) {
    const resp = await client.chat.completions.create({
      model: MODEL,
      messages,
      tools: TOOLS,
    });

    const msg = resp.choices[0].message;

    // 关键：手动构造 assistant 消息，保留 tool_calls
    messages.push({
      role: "assistant",
      content: msg.content,
      tool_calls: msg.tool_calls,
    });

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      console.log(`\n[完成，共 ${step} 步]\n${msg.content}`);
      return;
    }

    for (const call of msg.tool_calls) {
      const name = call.function.name;
      console.log(`[第 ${step} 步] ${name}(${call.function.arguments.slice(0, 80)})`);

      let result: string;
      try {
        const args = JSON.parse(call.function.arguments);
        const fn = TOOL_FUNCS[name];
        if (!fn) {
          result = `未知工具：${name}`;
        } else {
          result = await fn(args);
        }
      } catch (error: unknown) {
        result = `工具执行出错：${error instanceof Error ? error.message : String(error)}`;
      }

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: result,
      });
    }
  }

  console.log(`\n[达到 ${MAX_STEPS} 步上限，已停止]`);
}

const task = process.argv[2];
if (!task) {
  console.error('用法：npm run agent -- "你的任务"');
  process.exit(1);
}

run(task).catch((error) => {
  console.error(error);
  process.exit(1);
});