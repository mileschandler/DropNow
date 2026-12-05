/**
 * Cycle deadlines. 45 days today; AB 883 moves processing to "at least once
 * every 30 days" from 2027-01-01.
 * TODO(spec): CalPrivacy says more AB 883 detail is coming; confirm whether the
 * 30-day window applies to batches downloaded before 2027-01-01.
 */
export const AB883_EFFECTIVE = new Date("2027-01-01T00:00:00-08:00");
const DAY = 24 * 60 * 60 * 1000;

export function cycleDays(at: Date): number {
  return at.getTime() >= AB883_EFFECTIVE.getTime() ? 30 : 45;
}

export interface DeadlineStatus {
  /** Next download must happen by this time. */
  nextDownloadDue: Date;
  /** Responses for the current batch are due by this time (null if all reported). */
  responsesDue: Date | null;
  daysLeft: number;
  level: "ok" | "warn" | "urgent" | "overdue";
}

export function deadlineStatus(
  lastDownloadAt: Date | null,
  batchFullyReported: boolean,
  now: Date = new Date(),
): DeadlineStatus {
  if (!lastDownloadAt) {
    return { nextDownloadDue: now, responsesDue: null, daysLeft: 0, level: "overdue" };
  }
  const windowDays = Math.min(cycleDays(lastDownloadAt), cycleDays(now));
  const due = new Date(lastDownloadAt.getTime() + windowDays * DAY);
  const daysLeft = Math.floor((due.getTime() - now.getTime()) / DAY);
  const level = daysLeft < 0 ? "overdue" : daysLeft <= 3 ? "urgent" : daysLeft <= 10 ? "warn" : "ok";
  return { nextDownloadDue: due, responsesDue: batchFullyReported ? null : due, daysLeft, level };
}
