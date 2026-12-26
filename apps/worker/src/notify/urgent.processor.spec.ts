import type { Job } from 'bullmq';
import { expect, it, vi } from 'vitest';
import { UrgentProcessor } from './urgent.processor.js';

// Các index module nạp CoreModule (đọc env lúc import): chỉ cần hằng tên sự kiện và kiểu notifier.
vi.mock('@teachhub/core', () => ({ captureJobFailure: vi.fn() }));
vi.mock('@teachhub/db', () => ({ TxService: class {} }));
vi.mock('@teachhub/modules/attendance', () => ({
  ATTENDANCE_RECORDED: 'attendance_recorded',
}));
vi.mock('@teachhub/modules/schedule', () => ({
  SCHEDULE_CHANGED: 'schedule_changed',
}));
vi.mock('@teachhub/modules/notifications', () => ({
  AbsenceNotifier: class {},
  ScheduleChangedNotifier: class {},
}));

it('hàng urgent: báo vắng và đổi lịch tới đúng notifier', async () => {
  const absence = vi.fn().mockResolvedValue(undefined);
  const schedule = vi.fn().mockResolvedValue(undefined);
  const p = new UrgentProcessor(
    { handle: absence } as never,
    {} as never,
    { handle: schedule } as never,
  );
  const data = { eventId: 'e', tenantId: 't', payload: {} };
  await p.process({ name: 'schedule_changed', data } as Job);
  expect(schedule).toHaveBeenCalledExactlyOnceWith(data);
  expect(absence).not.toHaveBeenCalled();
  await p.process({ name: 'attendance_recorded', data } as Job);
  expect(absence).toHaveBeenCalledExactlyOnceWith(data);
  await expect(p.process({ name: 'loai_la', data } as Job)).rejects.toThrow(
    'loai_la',
  );
});
