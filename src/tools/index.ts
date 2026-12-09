/**
 * 工具入口：import 下面这些模块时，里面的 defineTool 就会执行注册。
 * 新增一个工具 = 在 tools/ 下新建文件 + 在这里加一行 import。
 */
import "./read.js";
import "./write.js";
import "./shell.js";
import "./skill.js";

export {
  defineTool,
  registerTool,
  execute,
  getSchemas,
  hasTool,
  listTools,
  truncateText,
  MAX_OUTPUT_CHARS,
  ToolSet,
  defaultToolSet,
  createToolSet,
} from "../registry.js";
export type { ToolArgs, ToolDef, ToolRun } from "../registry.js";
export {
  closePrompt,
  permission,
  REMEMBERABLE,
  resolveInWorkspace,
  WORKSPACE,
} from "../permissions.js";
export type { Decision, Risk } from "../permissions.js";
