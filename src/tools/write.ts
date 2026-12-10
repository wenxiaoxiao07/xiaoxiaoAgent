import { mkdir, writeFile as fsWriteFile } from "node:fs/promises";
import path from "node:path";
import { defineTool } from "../registry.js";
import { errText, resolveInProject, ROOT } from "./shared.js";

export const writeFileTool = defineTool({
  schema: {
    type: "function",
    function: {
      name: "write_file",
      description: "写入/覆盖项目内文件（路径相对项目根目录，目录不存在会自动创建）。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径，相对项目根目录" },
          content: { type: "string", description: "要写入的完整文件内容" },
        },
        required: ["path", "content"],
      },
    },
  },

  risk: "confirm",
  // 成功写入说明任务有实际进展，允许重新跑之前用过的验证命令。
  progress: true,

  async run({ path: p, content }) {
    const r = resolveInProject(p);
    if (!r.ok) return r.error;
    if (typeof content !== "string") return "写入失败：参数 content 必须是字符串";

    try {
      await mkdir(path.dirname(r.abs), { recursive: true });
      await fsWriteFile(r.abs, content, "utf-8");
      return `已写入 ${path.relative(ROOT, r.abs) || "."}（${content.length} 字符）`;
    } catch (e) {
      return `写入失败：${errText(e)}`;
    }
  },
});
