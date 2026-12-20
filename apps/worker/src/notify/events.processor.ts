import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Job } from 'bullmq';
import { captureJobFailure } from '@teachhub/core';
import { TAX_THRESHOLD_ALERT } from '@teachhub/modules/compliance';
import {
  BILLING_DRAFTS_READY,
  INVOICE_ISSUED,
  PAYMENT_CLAIM_CREATED,
  PAYMENT_CLAIM_REJECTED,
  PAYMENT_RECORDED,
  PAYMENT_REMINDER,
} from '@teachhub/modules/billing';
import {
  AbsenceReportedNotifier,
  BillingReadyNotifier,
  InvoiceIssuedNotifier,
  PaymentClaimNotifier,
  PaymentRecordedNotifier,
  PaymentReminderNotifier,
  ScheduleChangeNotifier,
  SubscriptionNotifier,
  TaxThresholdNotifier,
} from '@teachhub/modules/notifications';
import { STUDENT_ABSENCE_REPORTED } from '@teachhub/modules/family';
import {
  SCHEDULE_CHANGED,
  SCHEDULE_RULES_CHANGED,
} from '@teachhub/modules/schedule';
import {
  SUBSCRIPTION_ACTIVATED,
  SUBSCRIPTION_EXPIRING,
} from '@teachhub/modules/subscription';
import { OUTBOX_QUEUE_DEFAULT } from '../outbox/outbox-policy.js';

/**
 * Consumer duy nhất của hàng đợi `events` (một hàng đợi chỉ nên có một processor), phân loại theo tên sự kiện:
 * `billing_drafts_ready` (S5-BE-05) → thông báo + push giáo viên; `invoice_issued` (S5-BE-07) → thông báo + push + email phụ huynh; `payment_recorded` (S6-BE-02) → biên nhận push + email phụ huynh; `payment_reminder` (S6-BE-04) → nhắc nợ push + email phụ huynh; `payment_claim_created` / `payment_claim_rejected` (S8-BE-claims, US-7.7) → thông báo + push giáo viên / phụ huynh đã báo; `student_absence_reported` (US-3.4) → thông báo + push giáo viên; `subscription_expiring` (nhắc gia hạn) và `subscription_activated` (Pro kích hoạt) → thông báo + push chủ tenant; `tax_threshold_alert` (S8, US-9.5) → thông báo + push chủ tenant; `schedule_changed` (S4-BE-07) và `schedule_rules_changed` (đổi lịch lặp) → thông báo + push phụ huynh của lớp.
 */
@Processor(OUTBOX_QUEUE_DEFAULT)
@Injectable()
export class EventsProcessor extends WorkerHost {
  constructor(
    private readonly billingReady: BillingReadyNotifier,
    private readonly invoiceIssued: InvoiceIssuedNotifier,
    private readonly paymentRecorded: PaymentRecordedNotifier,
    private readonly paymentReminder: PaymentReminderNotifier,
    private readonly subscription: SubscriptionNotifier,
    private readonly taxThreshold: TaxThresholdNotifier,
    private readonly paymentClaim: PaymentClaimNotifier,
    private readonly absenceReported: AbsenceReportedNotifier,
    private readonly scheduleChange: ScheduleChangeNotifier,
  ) {
    super();
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, err: Error): void {
    captureJobFailure(job, err);
  }

  process(job: Job): Promise<void> {
    if (job.name === BILLING_DRAFTS_READY)
      return this.billingReady.handle(job.data);
    if (job.name === INVOICE_ISSUED) return this.invoiceIssued.handle(job.data);
    if (job.name === PAYMENT_CLAIM_CREATED)
      return this.paymentClaim.handleCreated(job.data);
    if (job.name === PAYMENT_CLAIM_REJECTED)
      return this.paymentClaim.handleRejected(job.data);
    if (job.name === STUDENT_ABSENCE_REPORTED)
      return this.absenceReported.handle(job.data);
    if (job.name === PAYMENT_RECORDED)
      return this.paymentRecorded.handle(job.data);
    if (job.name === PAYMENT_REMINDER)
      return this.paymentReminder.handle(job.data);
    if (job.name === SUBSCRIPTION_EXPIRING)
      return this.subscription.handleExpiring(job.data);
    if (job.name === SUBSCRIPTION_ACTIVATED)
      return this.subscription.handleActivated(job.data);
    if (job.name === TAX_THRESHOLD_ALERT)
      return this.taxThreshold.handle(job.data);
    if (job.name === SCHEDULE_CHANGED)
      return this.scheduleChange.handleSession(job.data);
    if (job.name === SCHEDULE_RULES_CHANGED)
      return this.scheduleChange.handleRules(job.data);
    // Loại khác chưa có consumer: ném lỗi để job giữ lại ở hàng `failed`, không bị nuốt im lặng.
    return Promise.reject(new Error(`chưa có xử lý cho sự kiện ${job.name}`));
  }
}
