/** Sự kiện outbox khi giáo viên dời, hủy hoặc tạo buổi bù (US-2.2). Chỉ chứa id và giờ, không có tên học viên. */
export const SCHEDULE_CHANGED = 'schedule_changed';

export interface ScheduleChangedPayload {
  change: 'rescheduled' | 'cancelled' | 'makeup';
  sessionId: string;
  classId: string;
  /** Giờ bắt đầu trước khi đổi (ISO UTC); null với buổi bù mới. */
  previousStartsAt: string | null;
  /** Giờ bắt đầu hiện tại (ISO UTC). */
  startsAt: string;
  reason: string | null;
  /** Buổi gốc đã hủy, chỉ có khi `change = makeup`. */
  makeupOf: string | null;
}

/** Sự kiện outbox khi `PUT /classes/{id}/schedule-rules` thật sự đổi buổi tương lai; phụ huynh nhận MỘT thông báo gộp. */
export const SCHEDULE_RULES_CHANGED = 'schedule_rules_changed';

export interface ScheduleRulesChangedPayload {
  classId: string;
  /** Ngày (giờ tenant) của buổi sớm nhất bị đổi/bỏ/thêm. */
  firstAffectedOn: string;
  /** Giờ bắt đầu (ISO UTC) của buổi sớm nhất bị đổi/bỏ/thêm, để biết có trong 24 giờ tới không. */
  firstAffectedAt: string;
  sessionsChanged: number;
  sessionsRemoved: number;
  sessionsAdded: number;
}
