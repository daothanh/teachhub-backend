import { Module } from '@nestjs/common';
import { JobsModule, MailerModule, PushModule } from '@teachhub/infra';
import { AbsenceNotifier } from './application/absence-notifier.service.js';
import { AbsenceReportedNotifier } from './application/absence-reported-notifier.service.js';
import { BillingReadyNotifier } from './application/billing-ready-notifier.service.js';
import { InvoiceIssuedNotifier } from './application/invoice-issued-notifier.service.js';
import { PaymentClaimNotifier } from './application/payment-claim-notifier.service.js';
import { PaymentRecordedNotifier } from './application/payment-recorded-notifier.service.js';
import { PaymentReminderNotifier } from './application/payment-reminder-notifier.service.js';
import { ScheduleChangedNotifier } from './application/schedule-changed-notifier.service.js';
import { TaxThresholdNotifier } from './application/tax-threshold-notifier.service.js';
import { SubscriptionNotifier } from './application/subscription-notifier.service.js';
import { DeferredPushJob } from './application/deferred-push.job.js';
import { PurgeStaleDevicesJob } from './application/devices.service.js';
import { SessionReminderJob } from './application/session-reminder.job.js';
import { WeeklyDigestJob } from './application/weekly-digest.job.js';

/** Phần không có controller của module notifications cho `worker` dùng (job nền, báo vắng). */
@Module({
  imports: [JobsModule, PushModule, MailerModule],
  providers: [
    PurgeStaleDevicesJob,
    DeferredPushJob,
    SessionReminderJob,
    WeeklyDigestJob,
    AbsenceNotifier,
    AbsenceReportedNotifier,
    BillingReadyNotifier,
    InvoiceIssuedNotifier,
    PaymentClaimNotifier,
    PaymentRecordedNotifier,
    PaymentReminderNotifier,
    ScheduleChangedNotifier,
    SubscriptionNotifier,
    TaxThresholdNotifier,
  ],
  exports: [
    PurgeStaleDevicesJob,
    DeferredPushJob,
    SessionReminderJob,
    WeeklyDigestJob,
    AbsenceNotifier,
    AbsenceReportedNotifier,
    BillingReadyNotifier,
    InvoiceIssuedNotifier,
    PaymentClaimNotifier,
    PaymentRecordedNotifier,
    PaymentReminderNotifier,
    ScheduleChangedNotifier,
    SubscriptionNotifier,
    TaxThresholdNotifier,
  ],
})
export class NotificationsJobsModule {}
