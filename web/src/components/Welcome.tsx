import type { IconName } from "./Icon";
import { Icon } from "./Icon";

interface WelcomeProps {
  onPick: (text: string) => void;
}

interface Suggestion {
  icon: IconName;
  title: string;
  description: string;
  prompt: string;
}

const SUGGESTIONS: Suggestion[] = [
  {
    icon: "file",
    title: "读懂当前项目",
    description: "扫描目录并总结项目结构",
    prompt: "请读取当前项目的目录结构，并用简洁的方式总结它是什么项目、由哪些模块组成。",
  },
  {
    icon: "terminal",
    title: "跑一次类型检查",
    description: "执行 tsc，有报错就一起修",
    prompt: "请运行类型检查（npx tsc --noEmit），如果有报错就帮我分析原因并修复。",
  },
  {
    icon: "sparkles",
    title: "解释执行流程",
    description: "看懂 Agent 的一轮循环",
    prompt:
      "请阅读 src/agent/loop.ts 与相关文件，解释这个 Agent 从接收任务到给出结果的完整执行流程。",
  },
  {
    icon: "pencil",
    title: "整理当前改动",
    description: "查看 git 差异并写总结",
    prompt: "请查看 git status 和 git diff，总结当前工作区里有哪些未提交的改动。",
  },
];

export function Welcome({ onPick }: WelcomeProps) {
  return (
    <div className="welcome">
      <span className="welcome-mark" aria-hidden="true">
        <Icon name="sparkles" size={26} />
      </span>
      <h1>今天，想让我帮你做什么？</h1>
      <p className="welcome-sub">
        我能读写这个工作区里的文件、执行命令，并把每一步执行过程完整展示给你。
      </p>

      <div className="suggestion-grid">
        {SUGGESTIONS.map((item) => (
          <button
            type="button"
            className="suggestion"
            key={item.title}
            onClick={() => onPick(item.prompt)}
          >
            <span className="suggestion-icon">
              <Icon name={item.icon} size={17} />
            </span>
            <span className="suggestion-text">
              <strong>{item.title}</strong>
              <span>{item.description}</span>
            </span>
            <Icon name="arrow-up" size={14} className="suggestion-arrow" />
          </button>
        ))}
      </div>

      <p className="welcome-foot">
        文件读写与命令执行都在本机完成；敏感操作会先弹窗征求你的确认。
      </p>
    </div>
  );
}
