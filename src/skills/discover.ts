import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DiscoverResult, SkillMeta } from "./types.js";

export const MAX_SKILL_BYTES = 32 * 1024;
export const MAX_DESCRIPTION_CHARS = 500;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface ParsedSkillFile {
  fields: Record<string, string | string[]>;
  body: string;
}

/**
 * 解析极简 YAML frontmatter（不引入依赖）：
 *   ---
 *   name: example
 *   description: 一句话说明
 *   allowed-tools: [read_file, run_shell]
 *   ---
 * 正文
 * 支持行内数组 [a, b] 和块数组（- a）。
 */
export function parseFrontmatter(raw: string): ParsedSkillFile | null {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return null;

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) return null;

  return {
    fields: parseYaml(lines.slice(1, end)),
    body: lines
      .slice(end + 1)
      .join("\n")
      .replace(/^\n+/, ""),
  };
}

export function discoverSkills(root: string): DiscoverResult {
  const skills: SkillMeta[] = [];
  const warnings: string[] = [];

  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error: unknown) {
    const code = (error as { code?: string }).code;
    if (code !== "ENOENT") {
      warnings.push(`无法读取技能目录 ${root}：${errorText(error)}`);
    }
    return { skills, warnings };
  }

  const seen = new Set<string>();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const dir = join(root, entry.name);
    const file = join(dir, "SKILL.md");
    const label = entry.name;

    let raw: string;
    try {
      if (statSync(file).size > MAX_SKILL_BYTES) {
        warnings.push(`跳过 ${label}：SKILL.md 超过 ${MAX_SKILL_BYTES / 1024}KB`);
        continue;
      }
      raw = readFileSync(file, "utf8");
    } catch (error: unknown) {
      warnings.push(`跳过 ${label}：无法读取 SKILL.md（${errorText(error)}）`);
      continue;
    }

    const parsed = parseFrontmatter(raw);
    if (!parsed) {
      warnings.push(`跳过 ${label}：frontmatter 缺失或未闭合`);
      continue;
    }

    const name = fieldString(parsed.fields, "name");
    const description = fieldString(parsed.fields, "description");

    if (!SKILL_NAME_RE.test(name)) {
      warnings.push(`跳过 ${label}：name 必须是 1-64 位小写字母/数字/短横线`);
      continue;
    }
    if (!directoryMatchesName(entry.name, name)) {
      warnings.push(`跳过 ${label}：目录名必须是 "${name}" 或 "${name}-<版本号>"`);
      continue;
    }
    if (!description) {
      warnings.push(`跳过 ${label}：缺少 description`);
      continue;
    }
    if (description.length > MAX_DESCRIPTION_CHARS) {
      warnings.push(`跳过 ${label}：description 超过 ${MAX_DESCRIPTION_CHARS} 字`);
      continue;
    }
    if (seen.has(name)) {
      warnings.push(`跳过 ${label}：技能名 "${name}" 重复`);
      continue;
    }

    seen.add(name);
    const allowedTools = fieldList(parsed.fields, "allowed-tools");
    skills.push({
      name,
      description,
      ...(allowedTools ? { allowedTools } : {}),
      path: file,
      dir,
    });
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  return { skills, warnings };
}

function parseYaml(lines: string[]): Record<string, string | string[]> {
  const fields: Record<string, string | string[]> = {};
  let currentKey: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (line.startsWith("- ") && currentKey) {
      const list = Array.isArray(fields[currentKey]) ? (fields[currentKey] as string[]) : [];
      list.push(unquote(line.slice(2).trim()));
      fields[currentKey] = list;
      continue;
    }

    const index = line.indexOf(":");
    if (index <= 0) continue;

    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    currentKey = key;

    if (!value) {
      fields[key] = [];
    } else if (value.startsWith("[") && value.endsWith("]")) {
      fields[key] = value
        .slice(1, -1)
        .split(",")
        .map((item) => unquote(item.trim()))
        .filter(Boolean);
    } else {
      fields[key] = unquote(value);
    }
  }

  return fields;
}

function fieldString(fields: Record<string, string | string[]>, key: string): string {
  const value = fields[key];
  return typeof value === "string" ? value.trim() : "";
}

function fieldList(
  fields: Record<string, string | string[]>,
  key: string,
): string[] | undefined {
  const value = fields[key];
  const items = typeof value === "string" ? value.split(/[,\s]+/) : value;
  const cleaned = (items ?? []).map((item) => item.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

function unquote(value: string): string {
  return value.replace(/^["']|["']$/g, "");
}

/**
 * 目录名允许带版本后缀，兼容技能市场常见的 `slug-1.0.1` 目录：
 * name 本身，或 `${name}-1.0.1` / `${name}-v2` 这类形式。
 */
function directoryMatchesName(dirName: string, name: string): boolean {
  if (dirName === name) return true;
  if (!dirName.startsWith(`${name}-`)) return false;
  return /^-v?\d+(\.\d+)*$/.test(dirName.slice(name.length));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
