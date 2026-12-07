import { relative } from "node:path";
import { defineTool } from "../registry.js";
import { getSkills, loadSkillBody } from "../skills/index.js";
import type { SkillMeta } from "../skills/types.js";

function findSkill(name: string): SkillMeta | undefined {
  return getSkills().find((skill) => skill.name === name);
}

function skillNameList(): string {
  return getSkills().map((skill) => skill.name).join(", ") || "无";
}

export const loadSkillTool = defineTool({
  schema: {
    type: "function",
    function: {
      name: "load_skill",
      description:
        "加载 skills/ 下某个技能的完整说明。任务与系统提示中的技能描述匹配时，先调用本工具加载，再按说明执行；不要凭技能名猜内容。",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "技能名，必须与系统提示中列出的名字一致",
          },
        },
        required: ["name"],
      },
    },
  },
  risk: "safe",
  preflight(args) {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name) return "参数错误：name 必须是非空字符串";
    if (!findSkill(name)) {
      return `未知技能：${name}（可用技能：${skillNameList()}）`;
    }
    return null;
  },
  async run({ name }) {
    const meta = findSkill(String(name));
    if (!meta) return `未知技能：${String(name)}（可用技能：${skillNameList()}）`;

    try {
      const body = loadSkillBody(meta).replace(/<\/skill>/gi, "<\\/skill>");
      const path = relative(process.cwd(), meta.path).split("\\").join("/");
      return `<skill name="${meta.name}" path="${path}">\n${body}\n</skill>`;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return `技能加载失败：${message}`;
    }
  },
});
