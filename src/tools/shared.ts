import { resolveInWorkspace, WORKSPACE } from "../permissions.js";

/** 项目根目录（与权限模块共用同一个工作区，可用 NAMI_WORKSPACE 覆盖） */
export const ROOT = WORKSPACE;

/** 单次读取的文件大小上限 */
export const MAX_READ_BYTES = 5 * 1024 * 1024;

/** 把 Buffer 转成文本：优先 UTF-8，失败则按 GBK（Windows 中文控制台/文件）解码 */
export function decode(buf: Buffer): string {
  if (!buf || buf.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch {
      return buf.toString("utf-8");
    }
  }
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 校验并解析路径，拒绝跳出项目目录的访问。
 * 真正的校验在 permissions.resolveInWorkspace（会展开符号链接/目录联接），
 * 这里只是给工具一个统一的结果格式。
 */
export function resolveInProject(
  p: unknown
): { ok: true; abs: string } | { ok: false; error: string } {
  if (typeof p !== "string" || p.trim() === "") {
    return { ok: false, error: "参数错误：path 必须是非空字符串" };
  }
  const abs = resolveInWorkspace(p);
  if (!abs) {
    return { ok: false, error: `拒绝访问：${p} 不在项目目录 ${ROOT} 内` };
  }
  return { ok: true, abs };
}
