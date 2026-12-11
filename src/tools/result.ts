/**
 * 工具结果判定的唯一来源。
 *
 * runLoop 用它判断一次调用是否真的执行、是否有进展；子智能体 runtime
 * 也用它决定是否把 write_file 计入 changedFiles。不要在这里之外再维护
 * 一份工具结果前缀表。
 */

/**
 * 判断这次工具调用是否真的开始执行了。
 * 权限拒绝、参数错误、未知工具等没有产生副作用，不应占用重复调用窗口。
 */
export function isToolResultExecuted(result: string): boolean {
  return !(
    result.startsWith("未知工具") ||
    result.startsWith("参数错误") ||
    result.startsWith("用户拒绝") ||
    result.startsWith("拒绝访问") ||
    result.startsWith("未执行") ||
    result.startsWith("未知技能") ||
    result.includes("禁止访问") ||
    result.includes("被策略禁用")
  );
}

/** 只有成功结果才代表任务有进展；失败命令重试仍应被重复检测覆盖。 */
export function isToolResultSuccess(result: string): boolean {
  return !(
    result.startsWith("工具执行出错") ||
    result.startsWith("命令执行出错") ||
    result.startsWith("命令超时") ||
    result.startsWith("读取失败") ||
    result.startsWith("写入失败") ||
    result.startsWith("未知技能") ||
    result.startsWith("参数错误") ||
    result.startsWith("用户拒绝") ||
    result.startsWith("拒绝访问") ||
    result.startsWith("未执行") ||
    result.startsWith("[MCP 工具返回错误]")
  );
}
