import { createToolSet, type ToolSet } from "../tools/index.js";
import type { PermissionManager } from "../permissions.js";
import type { PlanController } from "./controller.js";
import { createPlanTools } from "./tools.js";

/** Plan Mode 唯一允许的内置工具：只读调查，不注册 shell / write / MCP / delegate。 */
const PLAN_ALLOWED = new Set(["read_file", "list_dir"]);

export function createPlanToolSet(
  permission: PermissionManager,
  controller: PlanController,
): ToolSet {
  const set = createToolSet(undefined, permission);
  for (const name of set.listTools()) {
    if (!PLAN_ALLOWED.has(name)) set.remove(name);
  }
  for (const tool of createPlanTools(controller, "draft")) set.register(tool);
  return set;
}

/** 执行阶段：完整工具集 + 计划状态维护工具。 */
export function addExecutionPlanTools(set: ToolSet, controller: PlanController): void {
  for (const tool of createPlanTools(controller, "execute")) set.register(tool);
}
