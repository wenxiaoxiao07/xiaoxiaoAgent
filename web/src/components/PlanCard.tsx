import type { Plan, PlanStatus, PlanStepStatus } from "../types";
import { Icon } from "./Icon";

interface PlanCardProps {
  plan: Plan;
  running: boolean;
  onApprove: () => void;
  onReject: () => void;
  onResume: () => void;
}

const STATUS_LABEL: Record<PlanStatus, string> = {
  draft: "草稿",
  submitted: "待确认",
  approved: "已批准",
  executing: "执行中",
  completed: "已完成",
  blocked: "受阻",
  abandoned: "已放弃",
};

const STEP_LABEL: Record<PlanStepStatus, string> = {
  pending: "待开始",
  in_progress: "进行中",
  completed: "已完成",
  failed: "失败",
  blocked: "受阻",
};

export function PlanCard({ plan, running, onApprove, onReject, onResume }: PlanCardProps) {
  const completed = plan.steps.filter((step) => step.status === "completed").length;
  const percent = plan.steps.length ? Math.round((completed / plan.steps.length) * 100) : 0;

  return (
    <section className={`plan-card is-${plan.status}`} aria-label="执行计划">
      <header className="plan-card-head">
        <span className="plan-card-icon" aria-hidden="true">
          <Icon name="list" size={16} />
        </span>
        <div className="plan-card-heading">
          <h2>执行计划</h2>
          <p>
            {plan.steps.length} 个步骤 · 已完成 {completed}
            {plan.revision > 1 ? ` · 第 ${plan.revision} 版` : ""}
          </p>
        </div>
        <span className={`plan-status is-${plan.status}`}>{STATUS_LABEL[plan.status]}</span>
      </header>

      <p className="plan-goal">{plan.goal}</p>

      {plan.status === "blocked" && plan.rejectedReason ? (
        <p className="plan-note is-warn">执行受阻：{plan.rejectedReason}</p>
      ) : null}
      {plan.status === "submitted" ? (
        <div className="plan-progress">
          <div className="plan-progress-bar">
            <span style={{ width: `${percent}%` }} />
          </div>
          <span>{percent}%</span>
        </div>
      ) : null}

      <ol className="plan-steps">
        {plan.steps.map((step, index) => (
          <li className={`plan-step is-${step.status}`} key={step.id}>
            <span className={`plan-step-marker is-${step.status}`} aria-hidden="true">
              {step.status === "completed" ? <Icon name="check" size={12} /> : index + 1}
            </span>
            <div className="plan-step-body">
              <div className="plan-step-title">
                <strong>{step.title}</strong>
                <span className={`plan-step-status is-${step.status}`}>{STEP_LABEL[step.status]}</span>
              </div>
              {step.detail ? <p className="plan-step-detail">{step.detail}</p> : null}
              <p className="plan-step-acceptance">验收：{step.acceptance}</p>
              {step.files.length ? (
                <p className="plan-step-files">
                  文件：<code>{step.files.slice(0, 4).join("、")}</code>
                  {step.files.length > 4 ? ` 等 ${step.files.length} 个` : ""}
                </p>
              ) : null}
              {step.evidence?.length ? (
                <ul className="plan-step-evidence">
                  {step.evidence.map((item, evidenceIndex) => (
                    <li key={`${step.id}-evidence-${evidenceIndex}`}>{item}</li>
                  ))}
                </ul>
              ) : null}
              {step.blockedReason ? (
                <p className="plan-step-blocked">受阻原因：{step.blockedReason}</p>
              ) : null}
            </div>
          </li>
        ))}
      </ol>

      <footer className="plan-card-foot">
        {plan.status === "submitted" && !running ? (
          <>
            <p>批准后按计划执行；执行中仍可停止。</p>
            <div className="plan-actions">
              <button type="button" className="button ghost" onClick={onReject}>
                驳回
              </button>
              <button type="button" className="button primary" onClick={onApprove}>
                批准并执行
              </button>
            </div>
          </>
        ) : plan.status === "draft" ? (
          <p>计划尚未提交。继续对话可让智能体修改，确认后再提交。</p>
        ) : plan.status === "completed" ? (
          <p>计划已完成。结果与证据已写入会话记录。</p>
        ) : running ? (
          <p>正在按计划执行…</p>
        ) : plan.status === "approved" || plan.status === "executing" ? (
          <>
            <p>上次执行已中断，可以继续执行；已完成的步骤不会重跑。</p>
            <div className="plan-actions">
              <button type="button" className="button primary" onClick={onResume}>
                继续执行
              </button>
            </div>
          </>
        ) : null}
      </footer>
    </section>
  );
}
