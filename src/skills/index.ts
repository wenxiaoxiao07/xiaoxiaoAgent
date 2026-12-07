import { join } from "node:path";
import { clearSkillCache } from "./loader.js";
import { discoverSkills } from "./discover.js";
import type { DiscoverResult, SkillMeta } from "./types.js";

export * from "./types.js";
export {
  discoverSkills,
  parseFrontmatter,
  MAX_SKILL_BYTES,
  MAX_DESCRIPTION_CHARS,
} from "./discover.js";
export { loadSkillBody, clearSkillCache } from "./loader.js";

let rootOverride: string | null = null;
let cached: DiscoverResult | null = null;

/** 默认技能目录：环境变量优先，否则项目根下的 skills/ */
export function defaultSkillsRoot(): string {
  return process.env.NAMI_SKILLS_DIR ?? join(process.cwd(), "skills");
}

export function getSkillsResult(): DiscoverResult {
  if (!cached) cached = discoverSkills(rootOverride ?? defaultSkillsRoot());
  return cached;
}

export function getSkills(): SkillMeta[] {
  return getSkillsResult().skills;
}

export function getSkillWarnings(): string[] {
  return getSkillsResult().warnings;
}

/** 测试用：切换根目录并清空缓存；传 null 恢复默认目录。 */
export function setSkillsRoot(root: string | null): void {
  rootOverride = root;
  cached = null;
  clearSkillCache();
}

/** 给系统提示用的技能索引：只有名字和描述，正文由 load_skill 按需加载。 */
export function buildSkillIndex(skills: SkillMeta[] = getSkills()): string {
  if (skills.length === 0) return "";
  return [
    "可用技能（任务匹配时先调用 load_skill 加载完整说明，不要凭名字猜内容）：",
    ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
  ].join("\n");
}
