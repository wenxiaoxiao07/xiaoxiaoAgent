import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

export interface StdioTransportOptions {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  onLine(line: string): void;
  onStderr(chunk: string): void;
  onClose(reason: string): void;
}

/**
 * 只向 MCP 子进程透传运行所需的系统环境变量。
 *
 * 不能直接继承 process.env：那会把 DEEPSEEK_API_KEY 等主进程密钥交给
 * 第三方 MCP Server。Server 真正需要的密钥应由用户在配置的 env 里显式传入
 * （支持 ${VAR} 展开，展开发生在配置解析阶段）。
 */
const ENV_ALLOWLIST = new Set(
  [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TZ",
    "TMPDIR",
    "TMP",
    "TEMP",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "PROCESSOR_ARCHITECTURE",
    "NUMBER_OF_PROCESSORS",
  ].map((key) => key.toLowerCase()),
);

function childEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && ENV_ALLOWLIST.has(key.toLowerCase())) env[key] = value;
  }
  return { ...env, ...overrides };
}

/**
 * stdio 传输：一行一个 JSON-RPC 消息，子进程 stdout 只承载协议。
 * stderr 单独收集，便于配置错误时给用户看。
 */
export class StdioTransport {
  private readonly child: ChildProcess;
  private readonly reader: Interface;
  private readonly closeHandler: (reason: string) => void;
  private closed = false;
  private closeReason = "";

  constructor(options: StdioTransportOptions) {
    this.closeHandler = options.onClose;
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: childEnv(options.env),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    this.reader = createInterface({ input: this.child.stdout! });
    this.reader.on("line", (line) => {
      if (line.trim()) options.onLine(line);
    });

    let stderr = "";
    this.child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4_000);
      options.onStderr(chunk.toString("utf8"));
    });

    this.child.on("error", (error) => {
      this.finish(`启动失败：${error.message}${stderr ? `\n${stderr}` : ""}`);
    });
    this.child.on("exit", (code, signal) => {
      const detail = stderr ? `\n${stderr.trim()}` : "";
      this.finish(`进程退出（code=${code ?? "null"}, signal=${signal ?? "null"}）${detail}`);
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** 写一行 JSON；写入失败（管道已断）会抛错，由 Connection 转成调用错误。 */
  send(line: string): void {
    if (this.closed) throw new Error(this.closeReason || "MCP Server 已关闭");
    const stdin = this.child.stdin;
    if (!stdin || !stdin.writable) throw new Error("MCP Server 的 stdin 不可写");
    stdin.write(`${line}\n`);
  }

  /**
   * 结束进程。Windows 用 taskkill /T 结束整棵进程树（npx 会派生子进程），
   * POSIX 用独立进程组发 SIGTERM，超时再 SIGKILL。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    const pid = this.child.pid;

    await new Promise<void>((resolve) => {
      let settled = false;
      const settle = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          if (this.child.exitCode === null) this.child.kill("SIGKILL");
        } catch {
          // 已经退出
        }
        settle();
      }, 2_000);
      this.child.once("exit", settle);
      if (this.child.exitCode !== null) settle();

      if (pid === undefined) return;
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          }).on("error", () => {
            this.child.kill();
          });
        } else {
          process.kill(-pid, "SIGTERM");
        }
      } catch {
        this.child.kill();
      }
    });

    this.finish("客户端主动关闭");
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    this.reader.close();
    this.closeHandler(reason);
  }
}
