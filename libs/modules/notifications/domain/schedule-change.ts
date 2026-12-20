// Thông báo đổi lịch cho phụ huynh (US-2.2): thuần, không NestJS/Drizzle.

/** Buổi bị đổi bắt đầu trong chừng này thì tin khẩn: gửi ngay kể cả giờ yên lặng ("đổi lịch trong 24 giờ tới vẫn gửi ngay"). */
export const URGENT_WINDOW_MS = 24 * 3_600_000;

/** Có mốc nào (giờ cũ hoặc giờ mới của buổi) nằm trong `[now, now + 24h)` không. */
export function isScheduleUrgent(
  times: (string | null)[],
  now = new Date(),
): boolean {
  return times.some((t) => {
    if (!t) return false;
    const d = Date.parse(t) - now.getTime();
    return d >= 0 && d < URGENT_WINDOW_MS;
  });
}

export interface SessionChangeEvent {
  change: 'rescheduled' | 'cancelled' | 'makeup';
  sessionId: string;
  classId: string;
  previousStartsAt: string | null;
  startsAt: string;
  reason: string | null;
}

/**
 * Payload `schedule_changed` (đúng `scheduleChangedPayloadSchema`): `previousStartsAt` chỉ có khi dời buổi.
 * `fmt` đổi ISO UTC sang giờ tenant có offset.
 */
export function sessionChangeBody(
  e: SessionChangeEvent,
  className: string,
  fmt: (iso: string) => string,
) {
  return {
    classId: e.classId,
    className,
    sessionId: e.sessionId,
    change: e.change,
    sessionStartsAt: fmt(e.startsAt),
    previousStartsAt:
      e.change === 'rescheduled' && e.previousStartsAt
        ? fmt(e.previousStartsAt)
        : null,
    reason: e.reason,
  };
}
