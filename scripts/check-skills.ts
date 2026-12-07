import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidCutPoint } from "../src/context/cut.js";
import { emptyDoc, extractLoadedSkills, renderSummary } from "../src/context/spec.js";
import type { ChatMessage } from "../src/context/types.js";
import {
  MAX_SKILL_BYTES,
  buildSkillIndex,
  discoverSkills,
  getSkills,
  parseFrontmatter,
  setSkillsRoot,
} from "../src/skills/index.js";
import { execute } from "../src/tools/index.js";

let passed = 0;
let failed = 0;

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error instanceof Error ? error.message : String(error)}`);
  }
}

const root = mkdtempSync(join(tmpdir(), "dsh-skills-"));

function writeSkill(dirName: string, content: string): void {
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), content);
}

function skillFile(frontmatter: string, body: string): string {
  return `---\n${frontmatter}\n---\n${body}\n`;
}

writeSkill("alpha", skillFile("name: alpha\ndescription: Alpha 技能", "# Alpha\n\n步骤一：先读文件。"));
writeSkill(
  "beta",
  skillFile(
    "name: beta\ndescription: Beta 技能\nallowed-tools: [read_file, run_shell]",
    "# Beta\n\n步骤一。",
  ),
);
writeSkill("bad-name", skillFile("name: Bad_Name\ndescription: 名字不合法", "body"));
writeSkill("gamma", skillFile("name: delta\ndescription: 名字与目录不一致", "body"));
writeSkill(
  "versioned-1.2.3",
  skillFile("name: versioned\ndescription: 带版本后缀的目录", "body"),
);
writeSkill("no-desc", skillFile("name: no-desc", "body"));
writeSkill("no-frontmatter", "# 没有 frontmatter\n");
writeSkill(
  "oversized",
  skillFile(`name: oversized\ndescription: 超大技能`, "x".repeat(MAX_SKILL_BYTES + 10)),
);

async function main(): Promise<void> {
  console.log("Skills 加载测试");

  check("frontmatter：解析字段与正文，支持 CRLF", () => {
    const parsed = parseFrontmatter("---\r\nname: demo\r\ndescription: 演示\r\n---\r\n正文\r\n第二行");
    assert.ok(parsed);
    assert.equal(parsed.fields.name, "demo");
    assert.equal(parsed.fields.description, "演示");
    assert.equal(parsed.body, "正文\n第二行");
  });

  check("frontmatter：缺失或未闭合返回 null", () => {
    assert.equal(parseFrontmatter("# 没有"), null);
    assert.equal(parseFrontmatter("---\nname: x\n"), null);
  });

  check("发现技能：只收合法项，非法项进 warnings", () => {
    const result = discoverSkills(root);
    assert.deepEqual(
      result.skills.map((skill) => skill.name),
      ["alpha", "beta", "versioned"],
    );
    assert.deepEqual(result.skills[1].allowedTools, ["read_file", "run_shell"]);
    assert.equal(result.warnings.length, 5);
    assert.ok(result.warnings.some((warning) => warning.includes("bad-name")));
    assert.ok(result.warnings.some((warning) => warning.includes("gamma")));
    assert.ok(result.warnings.some((warning) => warning.includes("no-desc")));
    assert.ok(result.warnings.some((warning) => warning.includes("no-frontmatter")));
    assert.ok(result.warnings.some((warning) => warning.includes("oversized")));
  });

  check("技能索引只包含名字与描述", () => {
    const index = buildSkillIndex(discoverSkills(root).skills);
    assert.ok(index.includes("load_skill"));
    assert.ok(index.includes("- alpha: Alpha 技能"));
    assert.ok(index.includes("- beta: Beta 技能"));
  });

  check("tool 消息永远不是切分点", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "用技能" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "load_skill", arguments: '{"name":"alpha"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "技能正文" },
    ];
    assert.equal(isValidCutPoint(messages, 2), false);
  });

  check("压缩时提取已加载技能名", () => {
    const messages = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a", type: "function", function: { name: "load_skill", arguments: '{"name":"alpha"}' } },
          { id: "b", type: "function", function: { name: "load_skill", arguments: '{"name":"alpha"}' } },
        ],
      },
    ] as ChatMessage[];
    assert.deepEqual(extractLoadedSkills(messages), ["alpha"]);
  });

  check("二次压缩：从摘要消息里继续传递已加载技能", () => {
    const messages = [
      {
        role: "user",
        content: "前缀\n<loaded-skills>\n- alpha\n</loaded-skills>\n后缀",
      },
    ] as ChatMessage[];
    assert.deepEqual(extractLoadedSkills(messages), ["alpha"]);
  });

  check("摘要追加 <loaded-skills> 标签", () => {
    const doc = { ...emptyDoc(), goal: "测试" };
    const text = renderSummary(doc, { readFiles: [], modifiedFiles: [], commands: [] }, ["alpha"]);
    assert.ok(text.includes("<loaded-skills>"));
    assert.ok(text.includes("- alpha"));
  });

  await checkAsync("load_skill：读取真实技能并包上 <skill> 信封", async () => {
    setSkillsRoot(root);
    try {
      const text = await execute("load_skill", { name: "alpha" });
      assert.ok(text.includes('<skill name="alpha"'));
      assert.ok(text.includes("步骤一：先读文件"));
      assert.ok(text.includes("</skill>"));
    } finally {
      setSkillsRoot(null);
    }
  });

  await checkAsync("load_skill：未知技能给出可用列表且不执行", async () => {
    setSkillsRoot(root);
    try {
      const text = await execute("load_skill", { name: "nope" });
      assert.ok(text.includes("未知技能：nope"));
      assert.ok(text.includes("alpha"));
    } finally {
      setSkillsRoot(null);
    }
  });

  await checkAsync("load_skill：空名字被 preflight 拒绝", async () => {
    const text = await execute("load_skill", { name: "" });
    assert.ok(text.includes("参数错误"));
  });

  await checkAsync("权限：write_file 不能改 skills/", async () => {
    const text = await execute("write_file", { path: "skills/alpha/SKILL.md", content: "hacked" });
    assert.ok(text.includes("受保护目录"));
  });

  await checkAsync("权限：write_file 不能改 .agent/", async () => {
    const text = await execute("write_file", { path: ".agent/sessions/x/events.jsonl", content: "x" });
    assert.ok(text.includes("受保护目录"));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    setSkillsRoot(null);
    rmSync(root, { recursive: true, force: true });
  });
