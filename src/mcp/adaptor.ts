import type { PermissionManager } from "../permissions.js";
import { createToolSet, type ToolDef, type ToolSet } from "../tools/index.js";
import type { McpManager, McpToolInfo } from "./manager.js";

/** 把 MCP 工具目录转成统一 ToolDef；执行仍走 ToolSet.execute 的权限/截断/兜底。 */
export function toToolDef(manager: McpManager, info: McpToolInfo): ToolDef {
  return {
    schema: {
      type: "function",
      function: {
        name: info.qualifiedName,
        description: info.description,
        parameters: info.inputSchema,
      },
    },
    risk: info.safety,
    meta: { source: "mcp", server: info.server, tool: info.name },
    run: async (args) => {
      const fresh = manager.findTool(info.qualifiedName);
      if (!fresh) {
        return `MCP 工具不可用：${info.qualifiedName}（Server 可能已断开或工具列表已刷新，请重新确认可用工具）`;
      }
      const result = await manager.callTool(info.server, info.name, args);
      return result.isError ? `[MCP 工具返回错误]\n${result.text}` : result.text;
    },
  };
}

/**
 * 生成一次运行使用的工具集：内置工具 + 当前已就绪的 MCP 工具。
 * MCP 工具名统一为 mcp_<server>_<tool>，来源信息随 ToolDef.meta 进入确认弹窗与轨迹。
 */
export function createRuntimeToolSet(
  manager?: McpManager,
  permissionManager?: PermissionManager,
): ToolSet {
  const set = createToolSet(undefined, permissionManager);
  if (!manager) return set;

  for (const info of manager.listTools()) {
    if (set.hasTool(info.qualifiedName)) {
      console.error(`[mcp] 工具名冲突，已跳过：${info.qualifiedName}`);
      continue;
    }
    try {
      set.register(toToolDef(manager, info));
    } catch (error) {
      console.error(
        `[mcp] 注册工具 ${info.qualifiedName} 失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return set;
}
