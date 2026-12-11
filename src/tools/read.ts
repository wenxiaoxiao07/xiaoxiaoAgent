import { readdir, readFile as fsReadFile, stat } from "node:fs/promises";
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
  readOnly: true,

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

export const listDirTool = defineTool({
  schema: {
    type: "function",
    function: {
      name: "list_dir",
      description:
        "列出项目内某个目录的直接子项（路径相对项目根目录，默认根目录），只读、不需要确认。用于先了解目录结构再决定读哪些文件。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "目录路径，相对项目根目录；省略表示根目录" },
        },
      },
    },
  },

  risk: "safe",
  readOnly: true,

  async run({ path: p = "." }) {
    if (typeof p !== "string" || p.trim() === "") return "参数错误：path 必须是非空字符串";
    const r = resolveInProject(p);
    if (!r.ok) return r.error;

    try {
      const info = await stat(r.abs);
      if (!info.isDirectory()) return `列出失败：${p} 不是目录`;
      const entries = await readdir(r.abs, { withFileTypes: true });
      if (entries.length === 0) return "(空目录)";
      return entries
        .sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        })
        .slice(0, 500)
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
        .join("\n");
    } catch (e) {
      return `列出失败：${errText(e)}`;
    }
  },
});
