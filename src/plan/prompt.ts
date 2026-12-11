import { formatPlanForPrompt, type Plan } from "./types.js";

export function buildPlanModePrompt(base: string): string {
  return [
    base,
    "",
    "## 当前是 Plan Mode（只读规划阶段）",
    "- 你只能使用 read_file / list_dir / update_plan / submit_plan；工具集中没有 shell、write_file、MCP、skills、delegate_task。",
    "- 先调查代码，再调用 update_plan 提交完整计划。每次调用必须给出全部步骤，不要只给增量。",
    "- 每个步骤必须有 acceptance；涉及文件必须写进 files；可选 commands 只是执行阶段建议，规划阶段绝不运行。",
    "- 调查完成后调用 submit_plan 并立即停止。提交后不要继续调用工具，也不要在文本里假装已经执行。",
    "- 用户批准前，不要写文件、不要执行命令、不要声称已经完成任何代码修改。",
    "- 计划最多一个 in_progress；提交审批前所有步骤必须是 pending。",
  ].join("\n");
}

export function buildExecutionPrompt(base: string, plan: Plan): string {
  return [
    base,
    "",
    "## 当前是已批准计划的执行阶段",
    "严格按下面的计划执行。每完成一步，调用 update_plan 更新该步骤的 status/evidence。",
    "不得修改已批准步骤的标题、验收标准、文件、命令、依赖或风险；不得增删步骤。",
    "发现计划不可行时调用 request_replan，不要自行扩大范围或跳过验收。",
    "",
    formatPlanForPrompt(plan),
  ].join("\n");
}
