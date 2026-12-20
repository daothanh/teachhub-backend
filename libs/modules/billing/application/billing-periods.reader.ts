import { Injectable } from '@nestjs/common';
import { eq, max } from 'drizzle-orm';
import { billingPeriods, tenants, type Tx } from '@teachhub/db';
import { localDate } from '@teachhub/modules/schedule';
import {
  firstUnbilledPeriod,
  parseBillingSettings,
} from '../domain/billing-period.js';

/** Cổng đọc kỳ thu cho module khác (classes: xem trước đổi học phí, Figma J06). */
@Injectable()
export class BillingPeriodsReader {
  /** Kỳ `YYYY-MM` đầu tiên đổi học phí lớp có hiệu lực, theo ngày chốt và múi giờ của tenant. */
  async firstUnbilled(tx: Tx, tenantId: string, now = new Date()) {
    const [t] = await tx
      .select({ tz: tenants.timezone, settings: tenants.settings })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    const [last] = await tx
      .select({ m: max(billingPeriods.periodMonth) })
      .from(billingPeriods)
      .where(eq(billingPeriods.tenantId, tenantId));
    return firstUnbilledPeriod(
      localDate(now, t?.tz ?? 'Asia/Ho_Chi_Minh'),
      parseBillingSettings(t?.settings),
      last?.m ?? null,
    );
  }
}
