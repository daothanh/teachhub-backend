import { isScheduleUrgent, sessionChangeBody } from './schedule-change.js';

describe('isScheduleUrgent', () => {
  const now = new Date('2026-12-20T15:00:00Z');
  const h = (n: number) =>
    new Date(now.getTime() + n * 3_600_000).toISOString();

  it('buổi trong 24 giờ tới (giờ cũ hoặc giờ mới) → khẩn', () => {
    expect(isScheduleUrgent([h(1)], now)).toBe(true);
    expect(isScheduleUrgent([h(48), h(23.9)], now)).toBe(true);
    expect(isScheduleUrgent([h(0)], now)).toBe(true);
  });

  it('xa hơn 24 giờ, đã qua, hoặc null → không khẩn', () => {
    expect(isScheduleUrgent([h(24)], now)).toBe(false);
    expect(isScheduleUrgent([h(-1), h(30)], now)).toBe(false);
    expect(isScheduleUrgent([null], now)).toBe(false);
    expect(isScheduleUrgent([], now)).toBe(false);
  });
});

describe('sessionChangeBody', () => {
  const base = {
    sessionId: '019b2c00-0001-7a10-8a01-000000000001',
    classId: '019b2c00-0001-7a10-8a01-000000000002',
    previousStartsAt: '2026-12-23T11:00:00.000Z',
    startsAt: '2026-12-24T11:00:00.000Z',
    reason: 'Cô bận',
  };
  const fmt = (iso: string) => `${iso.slice(0, 10)}@vn`;

  it('dời buổi: có giờ cũ', () => {
    expect(
      sessionChangeBody({ ...base, change: 'rescheduled' }, 'Toán 9A', fmt),
    ).toEqual({
      classId: base.classId,
      className: 'Toán 9A',
      sessionId: base.sessionId,
      change: 'rescheduled',
      sessionStartsAt: '2026-12-24@vn',
      previousStartsAt: '2026-12-23@vn',
      reason: 'Cô bận',
    });
  });

  it('hủy và buổi bù: giờ cũ null', () => {
    expect(
      sessionChangeBody({ ...base, change: 'cancelled' }, 'Toán 9A', fmt)
        .previousStartsAt,
    ).toBeNull();
    expect(
      sessionChangeBody(
        { ...base, change: 'makeup', previousStartsAt: null, reason: null },
        'Toán 9A',
        fmt,
      ),
    ).toMatchObject({ change: 'makeup', previousStartsAt: null, reason: null });
  });
});
