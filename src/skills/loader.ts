import { readFileSync } from "node:fs";
import { MAX_SKILL_BYTES, parseFrontmatter } from "./discover.js";
import type { SkillMeta } from "./types.js";

const cache = new Map<string, string>();

/** 读取技能正文（不含 frontmatter），按路径缓存；超过上限直接报错而不是截断。 */
export function loadSkillBody(meta: SkillMeta): string {
  const cached = cache.get(meta.path);
  if (cached !== undefined) return cached;

  const raw = readFileSync(meta.path, "utf8");
  const body = parseFrontmatter(raw)?.body ?? raw;
  if (Buffer.byteLength(body) > MAX_SKILL_BYTES) {
    throw new Error(`技能 ${meta.name} 的正文超过 ${MAX_SKILL_BYTES / 1024}KB`);
  }

  cache.set(meta.path, body);
  return body;
}

export function clearSkillCache(): void {
  cache.clear();
}
