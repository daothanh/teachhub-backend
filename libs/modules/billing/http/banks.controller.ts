import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Public } from '@teachhub/core';
import { type Bank, BANKS } from '../domain/banks.js';

export const bankListSchema = z
  .object({
    items: z.array(
      z.object({
        bin: z.string().regex(/^\d{6}$/),
        shortName: z.string(),
        name: z.string(),
        transferSupported: z.boolean().meta({
          description:
            'Ngân hàng có hỗ trợ chuyển khoản theo VietQR. Màn chọn tài khoản nhận tiền chỉ hiện mục `true`; mục `false` chỉ để tra tên từ BIN',
        }),
      }),
    ),
  })
  .meta({
    id: 'BankList',
    example: {
      items: [
        {
          bin: '970436',
          shortName: 'Vietcombank',
          name: 'Ngân hàng TMCP Ngoại Thương Việt Nam',
          transferSupported: true,
        },
      ],
    },
  });

@ApiTags('banks')
@Public()
@Controller('banks')
export class BanksController {
  @Get()
  @ApiOperation({
    summary: 'Danh mục ngân hàng (BIN NAPAS) để chọn tài khoản nhận tiền',
    description:
      'Công khai, không phân trang. Giáo viên dùng để chọn ngân hàng, phụ huynh để tra tên từ `bankBin`. `bankName` của hóa đơn là `shortName` ở đây. Thứ tự do server quyết định.',
  })
  @ApiOkResponse({ standardSchema: bankListSchema })
  list(): { items: readonly Bank[] } {
    return { items: BANKS };
  }
}
