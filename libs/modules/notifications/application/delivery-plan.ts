import { sql } from 'drizzle-orm';
import type { Tx } from '@teachhub/db';
import { parseQuietWindow, quietUntil } from '../domain/quiet-hours.js';

/**
 * Giờ yên lặng của tenant (US-6.5): `now` trong khung thì trả mốc hết khung (ghi vào `notifications.send_after`), ngoài khung `null`.
 * Chỉ tin không khẩn gọi hàm này; tin khẩn luôn gửi ngay.
 */
export async function quietUntilFor(
  tx: Tx,
  tenantId: string,
  now = new Date(),
): Promise<Date | null> {
  const t = (
    await tx.execute<{ timezone: string; settings: unknown }>(
      sql`select timezone, settings from tenants where id = ${tenantId}`,
    )
  ).rows[0];
  return t ? quietUntil(now, t.timezone, parseQuietWindow(t.settings)) : null;
}

// Lớp của hóa đơn dùng chung với "Nhắc ngay" (billing kiểm trước khi ghi lời nhắc), nên đặt ở billing.
export { invoiceClassSettings } from '@teachhub/modules/billing';
