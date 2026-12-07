export interface SkillMeta {
  /** 技能名，必须与 skills/ 下的目录名一致 */
  name: string;
  description: string;
  /** 预留：未来可用于限制技能只能调用哪些工具 */
  allowedTools?: string[];
  /** SKILL.md 的绝对路径 */
  path: string;
  /** 技能目录的绝对路径 */
  dir: string;
}

export interface DiscoverResult {
  skills: SkillMeta[];
  warnings: string[];
}
