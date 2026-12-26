// @teachhub/core nạp ConfigModule (kiểm env) ngay khi import → đặt env tối thiểu trước.
vi.hoisted(() =>
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://a@b/c',
    REDIS_URL: 'redis://a',
    S3_REGION: 'x',
    S3_ACCESS_KEY_ID: 'x',
    S3_SECRET_ACCESS_KEY: 'x',
    S3_BUCKET_PRIVATE: 'x',
  }),
);

import { MAX_VND } from '@teachhub/core';
import { buildDraft, type InvoiceDraft } from './invoice-drafts.js';

const bp = { id: 'p1', tenantId: 't1' };
const draft = (total: number): InvoiceDraft => ({
  studentId: 's1',
  lines: [
    {
      id: 'l1',
      tenantId: 't1',
      invoiceId: '',
      position: 1,
      kind: 'session',
      description: 'Buổi 05/12',
      amount: total,
    },
  ],
  total,
  courses: [],
});

describe('buildDraft', () => {
  it('nối dòng chuyển kỳ rồi điều chỉnh kỳ trước, tổng khớp các dòng, gán replacesInvoiceId', () => {
    const adj = {
      sessionId: 'x1',
      date: '2026-11-05',
      className: 'Toán',
      amount: -100_000,
    };
    const r = buildDraft(bp, draft(800_000), [adj], 50_000, {
      replacesInvoiceId: 'a1',
    })!;
    expect(r.invoice).toMatchObject({
      periodId: 'p1',
      tenantId: 't1',
      studentId: 's1',
      totalAmount: 750_000,
      replacesInvoiceId: 'a1',
    });
    expect(r.lines.map((l) => [l.position, l.kind, l.amount])).toEqual([
      [1, 'session', 800_000],
      [2, 'carry_over', 50_000],
      [3, 'prev_adjustment', -100_000],
    ]);
    expect(r.lines.every((l) => l.invoiceId === r.invoice.id)).toBe(true);
  });

  it('vượt trần trước hoặc sau khi cộng chuyển kỳ → null; đúng trần thì được', () => {
    expect(buildDraft(bp, draft(MAX_VND + 1), [], -10)).toBeNull();
    expect(buildDraft(bp, draft(MAX_VND), [], 1)).toBeNull();
    expect(buildDraft(bp, draft(MAX_VND), [], 0)?.plan.total).toBe(MAX_VND);
  });

  it('đợt trả góp: đúng 1 khóa thì ghi đợt 2/3, 2 khóa thì để trống', () => {
    const one = { no: 2, count: 3 };
    const of = (courses: InvoiceDraft['courses']) => {
      const { invoice } = buildDraft(
        bp,
        { ...draft(1_000_000), courses },
        [],
        0,
      )!;
      return [invoice.installmentNo, invoice.installmentCount];
    };
    expect(of([one])).toEqual([2, 3]);
    expect(of([one, { no: 1, count: 2 }])).toEqual([null, null]);
  });
});
