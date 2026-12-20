import { describe, expect, it } from 'vitest';
import { diffSessions } from './schedule-impact.js';

const s = (id: string, sessionDate: string) => ({ id, sessionDate });

describe('diffSessions', () => {
  it('không đổi gì → toàn 0, firstAffectedOn null', () => {
    const snap = [s('a', '2026-12-16'), s('b', '2026-12-18')];
    expect(diffSessions(snap, snap)).toEqual({
      sessionsChanged: 0,
      sessionsRemoved: 0,
      sessionsAdded: 0,
      firstAffectedOn: null,
    });
  });

  it('đổi giờ cùng ngày tính là "đổi", đổi sang ngày khác là bỏ + thêm', () => {
    const before = [s('a', '2026-12-16'), s('b', '2026-12-18')];
    const after = [s('c', '2026-12-16'), s('d', '2026-12-19')];
    expect(diffSessions(before, after)).toEqual({
      sessionsChanged: 1,
      sessionsRemoved: 1,
      sessionsAdded: 1,
      firstAffectedOn: '2026-12-16',
    });
  });

  it('firstAffectedOn là ngày sớm nhất của cả buổi bỏ lẫn buổi thêm', () => {
    const before = [s('a', '2026-12-23')];
    const after = [s('a', '2026-12-23'), s('n', '2026-12-17')];
    expect(diffSessions(before, after)).toMatchObject({
      sessionsAdded: 1,
      firstAffectedOn: '2026-12-17',
    });
  });

  it('hai buổi bị xóa cùng ngày, một buổi mới → 1 đổi + 1 bỏ', () => {
    const before = [s('a', '2026-12-16'), s('b', '2026-12-16')];
    const after = [s('c', '2026-12-16')];
    expect(diffSessions(before, after)).toMatchObject({
      sessionsChanged: 1,
      sessionsRemoved: 1,
      sessionsAdded: 0,
    });
  });
});
