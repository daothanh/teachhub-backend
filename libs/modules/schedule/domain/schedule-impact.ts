// Tác động của lần thay lịch lặp lên buổi tương lai (Figma J04). Thuần, không NestJS/Drizzle.

export interface SessionSnap {
  id: string;
  sessionDate: string;
}

export interface SessionDiff {
  sessionsChanged: number;
  sessionsRemoved: number;
  sessionsAdded: number;
  firstAffectedOn: string | null;
}

/**
 * So ảnh chụp buổi tương lai trước và sau đối chiếu (theo `id`). Buổi bị xóa và buổi mới cùng ngày ghép thành
 * "đổi" (đổi giờ/thời lượng trong ngày); phần dư là bỏ hẳn hoặc thêm mới.
 */
export function diffSessions(
  before: SessionSnap[],
  after: SessionSnap[],
): SessionDiff {
  const afterIds = new Set(after.map((s) => s.id));
  const beforeIds = new Set(before.map((s) => s.id));
  const removed = before.filter((s) => !afterIds.has(s.id));
  const added = after.filter((s) => !beforeIds.has(s.id));
  const perDay = (xs: SessionSnap[]) => {
    const m = new Map<string, number>();
    for (const s of xs) m.set(s.sessionDate, (m.get(s.sessionDate) ?? 0) + 1);
    return m;
  };
  const addedByDay = perDay(added);
  let changed = 0;
  for (const [day, n] of perDay(removed)) {
    changed += Math.min(n, addedByDay.get(day) ?? 0);
  }
  const days = [...removed, ...added].map((s) => s.sessionDate).sort();
  return {
    sessionsChanged: changed,
    sessionsRemoved: removed.length - changed,
    sessionsAdded: added.length - changed,
    firstAffectedOn: days[0] ?? null,
  };
}
