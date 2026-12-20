import { randomUUID } from 'node:crypto';
import { startTestApp, type TestApp } from './support/app.js';
import { seedTenant, type SeededTenant } from './support/seed.js';

type Who = SeededTenant & { token: string };
type Row = Record<string, unknown>;

// US-1.5: nhập học viên vào lớp từ các dòng app đã đọc; xem trước → commit trong một giao dịch.
describe('student-imports API', () => {
  let t: TestApp;
  let A: Who;
  let B: Who;

  const mk = async (plan: 'free' | 'pro' = 'pro'): Promise<Who> => {
    const s = await seedTenant(t.worker, plan);
    return { ...s, token: await t.tokenFor(s.userId) };
  };
  const call = (
    who: Who,
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
    key: string = randomUUID(),
  ) =>
    t.app.inject({
      method,
      url: `/v1${url}`,
      payload,
      headers: {
        authorization: `Bearer ${who.token}`,
        ...(method === 'GET' ? {} : { 'idempotency-key': key }),
      },
    });
  const newClass = async (who: Who) => {
    const res = await call(who, 'POST', '/classes', {
      name: 'Toán 9A',
      subject: 'Toán',
      grade: 9,
      mode: 'online',
      startDate: '2026-12-14',
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  };
  const imp = (
    who: Who,
    classId: string,
    rows: Row[],
    commit = false,
    key?: string,
  ) =>
    call(
      who,
      'POST',
      `/classes/${classId}/student-imports`,
      { commit, rows },
      key,
    );
  const n = async (sql: string, params: unknown[]) =>
    (await t.worker.query(sql, params)).rows[0].n as number;
  const counts = async (who: Who) => ({
    students: await n(
      `select count(*)::int n from students where tenant_id = $1`,
      [who.tenantId],
    ),
    guardians: await n(
      `select count(*)::int n from guardians where tenant_id = $1`,
      [who.tenantId],
    ),
    enrollments: await n(
      `select count(*)::int n from enrollments where tenant_id = $1`,
      [who.tenantId],
    ),
  });

  beforeAll(async () => {
    t = await startTestApp();
    [A, B] = [await mk(), await mk()];
  }, 180_000);
  afterAll(() => t?.stop());

  it('xem trước: phân loại dòng, lỗi tiếng Việt, không ghi gì', async () => {
    const c = await newClass(A);
    await call(A, 'POST', '/students', {
      fullName: 'Trần Văn Bình',
      dob: '2012-05-01',
    });
    const before = await counts(A);
    const res = await imp(A, c, [
      {
        row: 2,
        fullName: 'Nguyễn Minh Anh',
        dob: '05/03/2012',
        guardianPhone: '+84 912 345 678',
      },
      { row: 3, fullName: 'tran van binh', dob: '1/5/2012' },
      { row: 4, fullName: '', dob: '31/02/2012', guardianPhone: '123' },
      { row: 5, fullName: 'NGUYEN MINH ANH', dob: '2012-03-05' },
    ]);
    expect(res.statusCode, res.body).toBe(200);
    const b = res.json();
    expect(b).toMatchObject({
      committed: false,
      total: 4,
      valid: 2,
      invalid: 2,
      created: 0,
      enrolled: 0,
      plan: { limit: null, current: 1, adding: 1, exceeds: false },
    });
    expect(b.rows.map((r: Row) => r.status)).toEqual([
      'new',
      'existing',
      'invalid',
      'invalid',
    ]);
    expect(b.rows[1].studentId).toEqual(expect.any(String));
    expect(b.rows[2].errors.map((e: Row) => e.code).sort()).toEqual([
      'INVALID_DATE',
      'INVALID_PHONE',
      'REQUIRED',
    ]);
    expect(b.rows[3].errors).toEqual([
      {
        field: 'fullName',
        code: 'DUPLICATE_IN_FILE',
        message: 'Trùng với dòng 2',
      },
    ]);
    expect(await counts(A)).toEqual(before);
  });

  it('commit: tạo mới + dùng lại hồ sơ có sẵn + ghi danh; chạy lại cùng khóa phát lại, khóa khác → already_enrolled', async () => {
    const c = await newClass(A);
    const [old] = (
      await t.worker.query(
        `select id from students where tenant_id = $1 and full_name = 'Trần Văn Bình'`,
        [A.tenantId],
      )
    ).rows;
    const before = await counts(A);
    const rows = [
      {
        row: 1,
        fullName: 'Lê Hoa',
        dob: '2011-01-02',
        guardianPhone: '0987.654.321',
      },
      { row: 2, fullName: 'Trần Văn Bình', dob: '01/05/2012' },
    ];
    const key = randomUUID();
    const res = await imp(A, c, rows, true, key);
    expect(res.statusCode, res.body).toBe(200);
    const b = res.json();
    expect(b).toMatchObject({ committed: true, created: 1, enrolled: 2 });
    expect(b.rows[1]).toMatchObject({ status: 'existing', studentId: old.id });
    expect(b.rows[0].studentId).toEqual(expect.any(String));
    expect(await counts(A)).toEqual({
      students: before.students + 1,
      guardians: before.guardians + 1,
      enrollments: before.enrollments + 2,
    });
    expect(
      (
        await t.worker.query(
          `select full_name, phone, relation from guardians where student_id = $1`,
          [b.rows[0].studentId],
        )
      ).rows,
    ).toEqual([
      {
        full_name: 'Phụ huynh của Lê Hoa',
        phone: '0987654321',
        relation: 'guardian',
      },
    ]);

    const replay = await imp(A, c, rows, true, key);
    expect(replay.json()).toEqual(b);
    expect((await counts(A)).students).toBe(before.students + 1);

    const again = await imp(A, c, rows, true);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().rows.map((r: Row) => r.status)).toEqual([
      'already_enrolled',
      'already_enrolled',
    ]);
    expect(again.json()).toMatchObject({ created: 0, enrolled: 0 });
  });

  it('A3: hai lần commit song song cùng các dòng → mỗi học viên chỉ tạo một lần, lần sau thấy hồ sơ đã có', async () => {
    const C = await mk();
    const c = await newClass(C);
    const rows = Array.from({ length: 20 }, (_, i) => ({
      row: i + 1,
      fullName: `Song Song ${i + 1}`,
      dob: '2012-03-04',
    }));
    const res = await Promise.all([
      imp(C, c, rows, true),
      imp(C, c, rows, true),
    ]);
    for (const r of res) expect(r.statusCode, r.body).toBe(200);
    expect(res.map((r) => r.json().created).sort((a, b) => a - b)).toEqual([
      0, 20,
    ]);
    expect(await counts(C)).toMatchObject({ students: 20, enrollments: 20 });
  });

  it('A4: hồ sơ lưu tên nhiều khoảng trắng vẫn khớp dòng nhập đã gộp khoảng trắng', async () => {
    const C = await mk();
    const c = await newClass(C);
    const id = randomUUID();
    await t.worker.query(
      `insert into students (id, tenant_id, full_name, dob) values ($1, $2, 'Khoảng  Trắng', '2012-03-04')`,
      [id, C.tenantId],
    );
    const res = await imp(C, c, [
      { row: 1, fullName: 'Khoảng Trắng', dob: '2012-03-04' },
    ]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().rows[0]).toMatchObject({
      status: 'existing',
      studentId: id,
    });
  });

  it('commit còn dòng lỗi → 422, không ghi gì', async () => {
    const c = await newClass(A);
    const before = await counts(A);
    const res = await imp(
      A,
      c,
      [
        { row: 1, fullName: 'Hợp Lệ' },
        { row: 2, fullName: '' },
      ],
      true,
    );
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_FAILED');
    expect(await counts(A)).toEqual(before);
  });

  it('lỗi cấp request → 422: rỗng, > 1000, row trùng, sai kiểu', async () => {
    const c = await newClass(A);
    for (const rows of [
      [],
      Array.from({ length: 1001 }, (_, i) => ({ row: i + 1, fullName: 'X' })),
      [
        { row: 1, fullName: 'a' },
        { row: 1, fullName: 'b' },
      ],
      [{ row: 'x', fullName: 'a' }],
    ]) {
      expect((await imp(A, c, rows as Row[])).statusCode).toBe(422);
    }
  });

  it('vượt hạn mức: xem trước báo exceeds, commit → 402 và không ghi gì', async () => {
    const X = await mk('free');
    const c = await newClass(X);
    await t.worker.query(
      `insert into students (id, tenant_id, full_name)
       select gen_random_uuid(), $1, 'HS ' || g from generate_series(1, 19) g`,
      [X.tenantId],
    );
    const rows = [
      { row: 1, fullName: 'Một' },
      { row: 2, fullName: 'Hai' },
    ];
    const preview = await imp(X, c, rows);
    expect(preview.json().plan).toEqual({
      limit: 20,
      current: 19,
      adding: 2,
      exceeds: true,
    });
    const before = await counts(X);
    const res = await imp(X, c, rows, true);
    expect(res.statusCode).toBe(402);
    expect(res.json().code).toBe('PLAN_LIMIT_EXCEEDED');
    expect(await counts(X)).toEqual(before);
  });

  it('lớp đã lưu trữ → 409', async () => {
    const c = await newClass(A);
    await call(A, 'POST', `/classes/${c}/archive`);
    expect((await imp(A, c, [{ row: 1, fullName: 'Ai Đó' }])).statusCode).toBe(
      409,
    );
  });

  it('tenant B không xem trước/nhập vào lớp của A (404), không đọc được hồ sơ của A', async () => {
    const c = await newClass(A);
    await call(A, 'POST', '/students', {
      fullName: 'Hồ Sơ Của A',
      dob: '2012-05-01',
    });
    expect(
      (
        await imp(
          B,
          c,
          [{ row: 1, fullName: 'Hồ Sơ Của A', dob: '2012-05-01' }],
          true,
        )
      ).statusCode,
    ).toBe(404);
    const cb = await newClass(B);
    const res = await imp(B, cb, [
      { row: 1, fullName: 'Hồ Sơ Của A', dob: '2012-05-01' },
    ]);
    expect(res.json().rows[0]).toMatchObject({
      status: 'new',
      studentId: null,
    });
  });
});
