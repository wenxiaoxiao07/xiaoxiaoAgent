import type { SessionSummary } from "../types";

export interface SessionGroup {
  key: string;
  label: string;
  items: SessionSummary[];
}

const DAY = 24 * 60 * 60 * 1000;

function monthLabel(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

/** 按最近更新时间把会话分组：今天 / 昨天 / 7 天内 / 30 天内 / 更早月份。 */
export function groupSessions(sessions: SessionSummary[], now: Date = new Date()): SessionGroup[] {
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sorted = [...sessions].sort((left, right) => right.updatedAt - left.updatedAt);
  const groups = new Map<string, SessionGroup>();

  const push = (key: string, label: string, session: SessionSummary) => {
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(session);
      return;
    }
    groups.set(key, { key, label, items: [session] });
  };

  for (const session of sorted) {
    const time = Number.isFinite(session.updatedAt) ? session.updatedAt : 0;
    if (time >= todayStart) {
      push("today", "今天", session);
    } else if (time >= todayStart - DAY) {
      push("yesterday", "昨天", session);
    } else if (time >= todayStart - 7 * DAY) {
      push("week", "7 天内", session);
    } else if (time >= todayStart - 30 * DAY) {
      push("month", "30 天内", session);
    } else {
      const date = new Date(time);
      const key = monthLabel(date);
      push(key, key, session);
    }
  }

  const fixedOrder = ["today", "yesterday", "week", "month"];
  const fixed = fixedOrder
    .map((key) => groups.get(key))
    .filter((group): group is SessionGroup => Boolean(group));
  const older = [...groups.values()]
    .filter((group) => !fixedOrder.includes(group.key))
    .sort((left, right) => right.key.localeCompare(left.key));

  return [...fixed, ...older];
}
