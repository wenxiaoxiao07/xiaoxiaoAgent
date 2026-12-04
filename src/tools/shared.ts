import path from "node:path";

/** 工具只允许在当前项目目录内操作 */
export const ROOT = process.cwd();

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

/** 校验并解析路径，拒绝跳出项目目录的访问 */
export function resolveInProject(
  p: unknown
): { ok: true; abs: string } | { ok: false; error: string } {
  if (typeof p !== "string" || p.trim() === "") {
    return { ok: false, error: "参数错误：path 必须是非空字符串" };
  }
  const abs = path.resolve(ROOT, p);
  const rel = path.relative(ROOT, abs);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    return { ok: false, error: `拒绝访问：${abs} 不在项目目录 ${ROOT} 内` };
  }
  return { ok: true, abs };
}
