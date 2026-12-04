import type OpenAI from "openai";

type ToolDef = OpenAI.ChatCompletionTool;

function tool(
  name: string,
  description: string,
  props: Record<string, string>
): ToolDef {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(props).map(([key, desc]) => [
            key,
            { type: "string", description: desc },
          ])
        ),
        required: Object.keys(props),
      },
    },
  };
}

export const TOOLS: ToolDef[] = [
  tool("read_file", "读取项目内文件内容（路径相对项目根目录）", { path: "文件路径" }),
  tool("write_file", "写入/覆盖项目内文件（路径相对项目根目录，会自动创建目录）", {
    path: "文件路径",
    content: "完整文件内容",
  }),
  tool("run_shell", "在项目根目录执行 shell 命令并返回输出（执行前需用户确认）", {
    command: "要执行的命令",
  }),
];
