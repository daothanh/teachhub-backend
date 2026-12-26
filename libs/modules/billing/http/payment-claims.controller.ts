import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ApiErrors,
  ApiIdempotencyKey,
  Ctx,
  type RequestContext,
} from '@teachhub/core';
import { TxService } from '@teachhub/db';
import { Idempotency } from '@teachhub/infra';
import { RequiresRole } from '@teachhub/modules/identity';
import { PaymentClaimsService } from '../application/payment-claims.service.js';
import {
  type CreatePaymentClaimRequest,
  createPaymentClaimRequestSchema,
  type PaymentClaim,
  type PaymentClaimList,
  paymentClaimListSchema,
  paymentClaimSchema,
  type ResolvePaymentClaimRequest,
  type ResolvePaymentClaimResult,
  resolvePaymentClaimRequestSchema,
  resolvePaymentClaimResultSchema,
  type TenantPaymentClaimPage,
  tenantPaymentClaimPageSchema,
  type TenantPaymentClaimsQuery,
  tenantPaymentClaimsQuerySchema,
} from './payment-claims.schemas.js';

const idParam = z.uuid();

// Hợp đồng Sprint 8 (S7-CT-01); thân hàm S8-BE-claims. US-7.7 (P1).
@ApiTags('billing')
@ApiBearerAuth('bearer')
@ApiErrors('UNAUTHENTICATED', 'TOKEN_EXPIRED', 'FORBIDDEN')
@Controller()
export class PaymentClaimsController {
  constructor(
    private readonly tx: TxService,
    private readonly idem: Idempotency,
    private readonly claims: PaymentClaimsService,
  ) {}

  @Post('family/invoices/:id/payment-claims')
  @RequiresRole('parent')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Phụ huynh báo đã chuyển khoản kèm ảnh biên lai (P03, US-7.7 AC1)',
    description:
      'Tệp biên lai tải trước bằng `POST /files/upload-urls` (`purpose = receipt`, `entityId` = hóa đơn) và `complete`. Một giao dịch: ghi `payment_claims` (`pending`), hóa đơn `issued`/`partially_paid` → `pending_confirmation`, hủy các lời nhắc nợ chưa gửi (tạm dừng, US-7.7 AC1; chạy lại khi bị từ chối) và đưa vào outbox sự kiện `payment_claim_created` để giáo viên nhận push. ' +
      'Hóa đơn của học viên chưa liên kết, của tenant khác, nháp hoặc không tồn tại → 404 `NOT_FOUND`. Hóa đơn đã hủy, đã thu đủ hoặc chưa phát hành → 409 `INVOICE_NOT_PAYABLE`. Đã có lần báo `pending` → 409 `CONFLICT_STALE` (không tạo trùng; chờ giáo viên xử lý). ' +
      'Chưa đồng ý điều khoản → 403 `CONSENT_REQUIRED`. Học sinh (`student`) gọi → 403 như mọi API học phí. Giới hạn 10 lần/phút/user.',
  })
  @ApiCreatedResponse({ standardSchema: paymentClaimSchema })
  @ApiIdempotencyKey()
  @ApiErrors(
    'VALIDATION_FAILED',
    'NOT_FOUND',
    'INVOICE_NOT_PAYABLE',
    'CONFLICT_STALE',
    'CONSENT_REQUIRED',
    'RATE_LIMITED',
  )
  create(
    @Ctx() ctx: RequestContext,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
    @Param('id', { schema: idParam }) id: string,
    @Body({ schema: createPaymentClaimRequestSchema })
    body: CreatePaymentClaimRequest,
  ): Promise<PaymentClaim> {
    return this.idem.run(req, reply, ctx, async (t) => ({
      status: 201,
      body: await this.claims.create(t, ctx.userId!, id, body),
    }));
  }

  @Get('invoices/:id/payment-claims')
  @RequiresRole('tenant_owner')
  @ApiOperation({
    summary: 'Các lần phụ huynh báo đã chuyển khoản của một hóa đơn (US-7.7)',
    description:
      'Bổ sung ngoài bảng Spec §5.4: giáo viên cần xem biên lai và `claim.id` để xử lý. Hóa đơn của tenant khác hoặc không tồn tại → 404 `NOT_FOUND`.',
  })
  @ApiOkResponse({ standardSchema: paymentClaimListSchema })
  @ApiErrors('VALIDATION_FAILED', 'NOT_FOUND')
  list(
    @Ctx() ctx: RequestContext,
    @Param('id', { schema: idParam }) id: string,
  ): Promise<PaymentClaimList> {
    return this.tx.run(ctx, (t) => this.claims.list(t, ctx.tenantId!, id));
  }

  @Get('payment-claims')
  @RequiresRole('tenant_owner')
  @ApiOperation({
    summary:
      'Các lần phụ huynh báo đã chuyển khoản của cả tenant (T11 "Phụ huynh báo đã chuyển")',
    description:
      'Mới trước (`createdAt`), phân trang offset `page`, `pageSize` (mặc định 20, tối đa 100). Lọc `status` (`pending`, `confirmed`, `rejected`); bỏ trống = mọi trạng thái. Mỗi dòng gồm các trường của `PaymentClaim` và thông tin hóa đơn (mã, kỳ, còn nợ, hạn), học viên, tên lớp để hiện danh sách mà không gọi thêm; xử lý bằng `POST /payment-claims/{id}/resolve`. Chỉ thấy lần báo của tenant đang chọn. Giá trị lọc ngoài danh sách → 422 `VALIDATION_FAILED`.',
  })
  @ApiOkResponse({ standardSchema: tenantPaymentClaimPageSchema })
  @ApiErrors('VALIDATION_FAILED')
  listTenant(
    @Ctx() ctx: RequestContext,
    @Query({ schema: tenantPaymentClaimsQuerySchema })
    query: TenantPaymentClaimsQuery,
  ): Promise<TenantPaymentClaimPage> {
    return this.tx.run(ctx, (t) =>
      this.claims.listTenant(t, ctx.tenantId!, query),
    );
  }

  @Post('payment-claims/:id/resolve')
  @HttpCode(200)
  @RequiresRole('tenant_owner')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Giáo viên xác nhận hoặc "Chưa nhận được" (US-7.7 AC2, AC3)',
    description:
      '`confirm`: xử lý như US-7.4 với hình thức chuyển khoản (thanh toán `bank_transfer`, dòng `revenue_ledger`, hủy nhắc nợ nếu thu đủ), lần báo `confirmed`. `reject`: lần báo `rejected` kèm `reason`, hóa đơn trở về `issued` hoặc `partially_paid` theo tổng thanh toán, nhắc nợ lập lại theo lịch (US-7.5), phụ huynh nhận thông báo. ' +
      'Lần báo không còn `pending` (đã xử lý, hoặc hóa đơn đã hủy) → 409 `CONFLICT_STALE`; gọi lại cùng `Idempotency-Key` trả đúng kết quả cũ. `confirm` khi hóa đơn không còn khoản nào thu được (vd. giáo viên đã ghi thu đủ) → 409 `INVOICE_NOT_PAYABLE` kèm `details` `{ status, remainingAmount }`, lần báo vẫn `pending`. Lần báo của tenant khác hoặc không tồn tại → 404 `NOT_FOUND`. Giới hạn 20 lần/phút/user.',
  })
  @ApiOkResponse({ standardSchema: resolvePaymentClaimResultSchema })
  @ApiIdempotencyKey()
  @ApiErrors(
    'VALIDATION_FAILED',
    'NOT_FOUND',
    'INVOICE_NOT_PAYABLE',
    'CONFLICT_STALE',
    'RATE_LIMITED',
  )
  resolve(
    @Ctx() ctx: RequestContext,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
    @Param('id', { schema: idParam }) id: string,
    @Body({ schema: resolvePaymentClaimRequestSchema })
    body: ResolvePaymentClaimRequest,
  ): Promise<ResolvePaymentClaimResult> {
    return this.idem.run(req, reply, ctx, async (t) => ({
      status: 200,
      body: await this.claims.resolve(
        t,
        { tenantId: ctx.tenantId!, userId: ctx.userId! },
        id,
        body,
      ),
    }));
  }
}
