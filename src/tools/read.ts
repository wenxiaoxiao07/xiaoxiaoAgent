import { readFile as fsReadFile, stat } from "node:fs/promises";
import { defineTool } from "../registry.js";
import { decode, errText, MAX_READ_BYTES, resolveInProject } from "./shared.js";

export const readFileTool = defineTool({
  schema: {
    type: "function",
    function: {
      name: "read_file",
      description:
        "读取项目内文本文件的内容（路径相对项目根目录），只读、不需要确认。读取文件内容请优先用这个工具，不要用 run_shell 的 cat/type；内容过长会自动截断。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径，相对项目根目录" },
        },
        required: ["path"],
      },
    },
  },

  risk: "safe",

  async run({ path: p }) {
    const r = resolveInProject(p);
    if (!r.ok) return r.error;

    try {
      const info = await stat(r.abs);
      if (!info.isFile()) return `读取失败：${p} 不是文件`;
      if (info.size > MAX_READ_BYTES) {
        return `读取失败：文件过大（${(info.size / 1024 / 1024).toFixed(1)} MB）`;
      }
      const text = decode(await fsReadFile(r.abs));
      return text.length === 0 ? "(空文件)" : text;
    } catch (e) {
      return `读取失败：${errText(e)}`;
    }
  },
});
