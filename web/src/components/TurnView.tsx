import { useState } from "react";
import type { TimelineTurn } from "../types";
import { formatClock } from "../lib/timeline";
import { ExecutionTrace } from "./ExecutionTrace";
import { Icon } from "./Icon";
import { Markdown } from "./Markdown";

interface TurnViewProps {
  turn: TimelineTurn;
  latest: boolean;
  now: number;
}

export function TurnView({ turn, latest, now }: TurnViewProps) {
  const [copied, setCopied] = useState(false);

  const copyAnswer = () => {
    void navigator.clipboard
      ?.writeText(turn.answer)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => undefined);
  };

  return (
    <article className="turn" id={`turn-${turn.id}`}>
      {turn.hiddenUser ? null : (
        <div className="turn-user">
          <div className="user-bubble">{turn.user}</div>
        </div>
      )}

      <ExecutionTrace turn={turn} latest={latest} now={now} />

      {turn.answer ? (
        <div className="assistant-block">
          <span className="assistant-avatar" aria-hidden="true">
            <Icon name="sparkles" size={16} />
          </span>
          <div className="assistant-main">
            <Markdown text={turn.answer} />
            <div className="answer-meta">
              <span>{formatClock(turn.startedAt)}</span>
              <button type="button" className="answer-copy" onClick={copyAnswer}>
                <Icon name={copied ? "check" : "copy"} size={13} />
                {copied ? "已复制" : "复制"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </article>
  );
}
