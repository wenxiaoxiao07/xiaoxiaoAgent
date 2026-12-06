import { execute } from "../src/tools/index.js";
import { detectUnixCommand, unixMismatchHint } from "../src/tools/shell.js";

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error(`      ${error instanceof Error ? error.message : String(error)}`);
  }
}

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  console.log("\n== shell 平台兼容检查 ==\n");

  const unixCommands = [
    "ls -a",
    "cat package.json",
    'grep -r "API_KEY" .',
    "rm -rf build",
    'find . -maxdepth 3 -name "*.ts"',
    "git status && ls",
    "echo hi 2>/dev/null",
  ];
  for (const command of unixCommands) {
    await check(`拦截 Unix 写法：${command}`, () => {
      expect(detectUnixCommand(command), `应该识别为 Unix 命令：${command}`);
    });
  }

  const windowsCommands = [
    "dir /b",
    "dir /s /b *.ts",
    "type package.json",
    'findstr /s /i "API_KEY" *.ts',
    'node -e "console.log(1)"',
    "git status",
    "npm run check:permissions",
    "wsl ls",
  ];
  for (const command of windowsCommands) {
    await check(`放行 Windows/合法写法：${command}`, () => {
      expect(!detectUnixCommand(command), `不应误判：${command}`);
    });
  }

  if (process.platform === "win32") {
    await check("Windows 下 ls 会得到明确的纠正提示", () => {
      const hint = unixMismatchHint("ls -a");
      expect(hint !== null, "应该返回提示");
      if (hint === null) return;
      expect(hint.includes("dir") && hint.includes("read_file"), "提示应给出替代写法");
    });

    await check("execute 在权限确认之前拦截 Unix 命令", async () => {
      const output = await execute("run_shell", { command: "ls -a" });
      expect(output.includes("未执行"), `应直接拒绝执行，实际：${output.slice(0, 120)}`);
    });
  } else {
    await check("非 Windows 不拦截 Unix 命令", () => {
      expect(unixMismatchHint("ls -a") === null, "非 Windows 应返回 null");
    });
  }

  console.log(`\n结果：${passed} 通过，${failed} 失败\n`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
