export interface Bank {
  /** Mã BIN NAPAS 6 chữ số. */
  bin: string;
  shortName: string;
  name: string;
  /** Cờ `transferSupported` của nguồn; app chỉ cho chọn mục true, mục false chỉ để tra tên. */
  transferSupported: boolean;
}

/**
 * Danh mục ngân hàng nhận chuyển khoản VietQR, giữ nguyên thứ tự của nguồn.
 * Nguồn: https://api.vietqr.io/v2/banks (VietQR.io), chép ngày 26/12/2026: 78 dòng, bỏ `ViCasso` vì trùng BIN 971022
 * với `BaoKim`; tên đã chuẩn hóa Unicode NFC. Cập nhật: tải lại nguồn rồi thay danh sách, không sửa BIN theo trí nhớ.
 */
export const BANKS: readonly Bank[] = [
  {
    bin: '970415',
    shortName: 'VietinBank',
    name: 'Ngân hàng TMCP Công thương Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970436',
    shortName: 'Vietcombank',
    name: 'Ngân hàng TMCP Ngoại Thương Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970418',
    shortName: 'BIDV',
    name: 'Ngân hàng TMCP Đầu tư và Phát triển Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970405',
    shortName: 'Agribank',
    name: 'Ngân hàng Nông nghiệp và Phát triển Nông thôn Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970448',
    shortName: 'OCB',
    name: 'Ngân hàng TMCP Phương Đông',
    transferSupported: true,
  },
  {
    bin: '970422',
    shortName: 'MBBank',
    name: 'Ngân hàng TMCP Quân đội',
    transferSupported: true,
  },
  {
    bin: '970407',
    shortName: 'Techcombank',
    name: 'Ngân hàng TMCP Kỹ thương Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970416',
    shortName: 'ACB',
    name: 'Ngân hàng TMCP Á Châu',
    transferSupported: true,
  },
  {
    bin: '970432',
    shortName: 'VPBank',
    name: 'Ngân hàng TMCP Việt Nam Thịnh Vượng',
    transferSupported: true,
  },
  {
    bin: '970423',
    shortName: 'TPBank',
    name: 'Ngân hàng TMCP Tiên Phong',
    transferSupported: true,
  },
  {
    bin: '970403',
    shortName: 'Sacombank',
    name: 'Ngân hàng TMCP Sài Gòn Tài Lộc',
    transferSupported: true,
  },
  {
    bin: '970437',
    shortName: 'HDBank',
    name: 'Ngân hàng TMCP Phát triển Thành phố Hồ Chí Minh',
    transferSupported: true,
  },
  {
    bin: '970454',
    shortName: 'VietCapitalBank',
    name: 'Ngân hàng TMCP Bản Việt',
    transferSupported: true,
  },
  {
    bin: '970429',
    shortName: 'SCB',
    name: 'Ngân hàng TMCP Sài Gòn',
    transferSupported: true,
  },
  {
    bin: '970441',
    shortName: 'VIB',
    name: 'Ngân hàng TMCP Quốc tế Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970443',
    shortName: 'SHB',
    name: 'Ngân hàng TMCP Sài Gòn - Hà Nội',
    transferSupported: true,
  },
  {
    bin: '970431',
    shortName: 'Eximbank',
    name: 'Ngân hàng TMCP Xuất Nhập khẩu Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970426',
    shortName: 'MSB',
    name: 'Ngân hàng TMCP Hàng Hải',
    transferSupported: true,
  },
  {
    bin: '546034',
    shortName: 'CAKE',
    name: 'TMCP Việt Nam Thịnh Vượng - Ngân hàng số CAKE by VPBank',
    transferSupported: true,
  },
  {
    bin: '546035',
    shortName: 'Ubank',
    name: 'TMCP Việt Nam Thịnh Vượng - Ngân hàng số Ubank by VPBank',
    transferSupported: true,
  },
  {
    bin: '971005',
    shortName: 'ViettelMoney',
    name: 'Tổng Công ty Dịch vụ số Viettel - Chi nhánh tập đoàn công nghiệp viễn thông Quân Đội',
    transferSupported: false,
  },
  {
    bin: '963388',
    shortName: 'Timo',
    name: 'Ngân hàng số Timo by Ban Viet Bank (Timo by Ban Viet Bank)',
    transferSupported: true,
  },
  {
    bin: '971011',
    shortName: 'VNPTMoney',
    name: 'Trung tâm dịch vụ tài chính số VNPT- Chi nhánh Tổng công ty truyền thông (VNPT Fintech)',
    transferSupported: false,
  },
  {
    bin: '970400',
    shortName: 'SaigonBank',
    name: 'Ngân hàng TMCP Sài Gòn Công Thương',
    transferSupported: true,
  },
  {
    bin: '970409',
    shortName: 'BacABank',
    name: 'Ngân hàng TMCP Bắc Á',
    transferSupported: true,
  },
  {
    bin: '970412',
    shortName: 'PVcomBank',
    name: 'Ngân hàng TMCP Đại Chúng Việt Nam',
    transferSupported: true,
  },
  {
    bin: '971133',
    shortName: 'PVcomBank Pay',
    name: 'Ngân hàng số PVcomBank',
    transferSupported: true,
  },
  {
    bin: '971025',
    shortName: 'MoMo',
    name: 'CTCP Dịch Vụ Di Động Trực Tuyến',
    transferSupported: true,
  },
  {
    bin: '970414',
    shortName: 'MBV',
    name: 'Ngân hàng TNHH MTV Việt Nam Hiện Đại',
    transferSupported: true,
  },
  {
    bin: '970419',
    shortName: 'NCB',
    name: 'Ngân hàng TMCP Quốc Dân',
    transferSupported: true,
  },
  {
    bin: '970424',
    shortName: 'ShinhanBank',
    name: 'Ngân hàng TNHH MTV Shinhan Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970425',
    shortName: 'ABBANK',
    name: 'Ngân hàng TMCP An Bình',
    transferSupported: true,
  },
  {
    bin: '970427',
    shortName: 'VietABank',
    name: 'Ngân hàng TMCP Việt Á',
    transferSupported: true,
  },
  {
    bin: '970428',
    shortName: 'NamABank',
    name: 'Ngân hàng TMCP Nam Á',
    transferSupported: true,
  },
  {
    bin: '970430',
    shortName: 'PGBank',
    name: 'Ngân hàng TMCP Thịnh vượng và Phát triển',
    transferSupported: true,
  },
  {
    bin: '970433',
    shortName: 'VietBank',
    name: 'Ngân hàng TMCP Việt Nam Thương Tín',
    transferSupported: true,
  },
  {
    bin: '970438',
    shortName: 'BaoVietBank',
    name: 'Ngân hàng TMCP Bảo Việt',
    transferSupported: true,
  },
  {
    bin: '970440',
    shortName: 'SeABank',
    name: 'Ngân hàng TMCP Đông Nam Á',
    transferSupported: true,
  },
  {
    bin: '970446',
    shortName: 'COOPBANK',
    name: 'Ngân hàng Hợp tác xã Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970449',
    shortName: 'LPBank',
    name: 'Ngân hàng TMCP Lộc Phát Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970452',
    shortName: 'KienLongBank',
    name: 'Ngân hàng TMCP Kiên Long',
    transferSupported: true,
  },
  {
    bin: '668888',
    shortName: 'KBank',
    name: 'Ngân hàng Đại chúng TNHH Kasikornbank',
    transferSupported: true,
  },
  {
    bin: '970467',
    shortName: 'KEBHANAHN',
    name: 'Ngân hàng KEB Hana – Chi nhánh Hà Nội',
    transferSupported: false,
  },
  {
    bin: '168999',
    shortName: 'CUBHCM',
    name: 'Ngân hàng Cathay United Bank – Chi nhánh Hồ Chí Minh',
    transferSupported: false,
  },
  {
    bin: '977777',
    shortName: 'MAFC',
    name: 'Công ty Tài chính TNHH MTV Mirae Asset (Việt Nam)',
    transferSupported: false,
  },
  {
    bin: '963326',
    shortName: 'TNEX',
    name: 'TNEX by MSB',
    transferSupported: false,
  },
  {
    bin: '971101',
    shortName: 'ZaloPay',
    name: 'Ví điện tử ZaloPay',
    transferSupported: true,
  },
  {
    bin: '971022',
    shortName: 'BaoKim',
    name: 'Công ty Cổ phần Thương mại Điện tử Bảo Kim',
    transferSupported: true,
  },
  {
    bin: '970466',
    shortName: 'KEBHanaHCM',
    name: 'Ngân hàng KEB Hana – Chi nhánh Thành phố Hồ Chí Minh',
    transferSupported: false,
  },
  {
    bin: '999888',
    shortName: 'VBSP',
    name: 'Ngân hàng Chính sách Xã hội',
    transferSupported: false,
  },
  {
    bin: '971032',
    shortName: 'MVAS',
    name: 'Trung tâm Dịch vụ số Mobifone – Chi nhánh Tổng Công ty viễn thông Mobifone',
    transferSupported: true,
  },
  {
    bin: '963669',
    shortName: 'ICBC',
    name: 'Ngân hàng Công thương Trung Quốc – Chi nhánh thành phố Hà Nội',
    transferSupported: false,
  },
  {
    bin: '963686',
    shortName: 'ESUN',
    name: 'Ngân hàng Thương mại TNHH E.SUN – Chi nhánh Đồng Nai (ESUNBANK)',
    transferSupported: false,
  },
  {
    bin: '970465',
    shortName: 'BSP',
    name: 'Ngân hàng SinoPac - Chi nhánh Thành phố Hồ Chí Minh',
    transferSupported: false,
  },
  {
    bin: '963688',
    shortName: 'BOCHK',
    name: 'Ngân hàng Bank of China (Hong Kong) Limited – Chi nhánh Hồ Chí Minh',
    transferSupported: false,
  },
  {
    bin: '963668',
    shortName: 'BNP HN',
    name: 'Ngân hàng BNP Paribas – Chi nhánh Hà Nội',
    transferSupported: false,
  },
  {
    bin: '555666',
    shortName: 'BIDC',
    name: 'Ngân hàng Đầu Tư Và Phát Triển Campuchia - Chi nhánh Hà Nội',
    transferSupported: false,
  },
  {
    bin: '963666',
    shortName: 'BNP HCM',
    name: 'Ngân hàng BNP Paribas – Chi nhánh Thành phố Hồ Chí Minh',
    transferSupported: false,
  },
  {
    bin: '970434',
    shortName: 'IndovinaBank',
    name: 'Ngân hàng TNHH Indovina',
    transferSupported: true,
  },
  {
    bin: '970444',
    shortName: 'CBBank',
    name: 'Ngân hàng Thương mại trách nhiệm hữu hạn một thành viên Ngoại thương Công nghệ số (Vietcombank Neo Limited)',
    transferSupported: true,
  },
  {
    bin: '422589',
    shortName: 'CIMB',
    name: 'Ngân hàng TNHH MTV CIMB Việt Nam',
    transferSupported: true,
  },
  {
    bin: '796500',
    shortName: 'DBSBank',
    name: 'DBS Bank Ltd - Chi nhánh Thành phố Hồ Chí Minh',
    transferSupported: false,
  },
  {
    bin: '970406',
    shortName: 'Vikki',
    name: 'Ngân hàng TNHH Một thành viên số Vikki',
    transferSupported: false,
  },
  {
    bin: '970408',
    shortName: 'GPBank',
    name: 'Ngân hàng Thương mại TNHH MTV Dầu Khí Toàn Cầu',
    transferSupported: false,
  },
  {
    bin: '970442',
    shortName: 'HongLeong',
    name: 'Ngân hàng TNHH MTV Hong Leong Việt Nam',
    transferSupported: false,
  },
  {
    bin: '458761',
    shortName: 'HSBC',
    name: 'Ngân hàng TNHH MTV HSBC (Việt Nam)',
    transferSupported: false,
  },
  {
    bin: '970455',
    shortName: 'IBKHN',
    name: 'Ngân hàng Công nghiệp Hàn Quốc - Chi nhánh Hà Nội',
    transferSupported: false,
  },
  {
    bin: '970456',
    shortName: 'IBKHCM',
    name: 'Ngân hàng Công nghiệp Hàn Quốc - Chi nhánh TP. Hồ Chí Minh',
    transferSupported: false,
  },
  {
    bin: '533948',
    shortName: 'Citibank',
    name: 'Ngân hàng Citibank, N.A. - Chi nhánh Hà Nội',
    transferSupported: false,
  },
  {
    bin: '801011',
    shortName: 'Nonghyup',
    name: 'Ngân hàng Nonghyup - Chi nhánh Hà Nội',
    transferSupported: false,
  },
  {
    bin: '970439',
    shortName: 'PublicBank',
    name: 'Ngân hàng TNHH MTV Public Việt Nam',
    transferSupported: false,
  },
  {
    bin: '970410',
    shortName: 'StandardChartered',
    name: 'Ngân hàng TNHH MTV Standard Chartered Bank Việt Nam',
    transferSupported: false,
  },
  {
    bin: '970458',
    shortName: 'UnitedOverseas',
    name: 'Ngân hàng United Overseas - Chi nhánh TP. Hồ Chí Minh',
    transferSupported: false,
  },
  {
    bin: '970421',
    shortName: 'VRB',
    name: 'Ngân hàng Liên doanh Việt - Nga',
    transferSupported: false,
  },
  {
    bin: '970457',
    shortName: 'Woori',
    name: 'Ngân hàng TNHH MTV Woori Việt Nam',
    transferSupported: true,
  },
  {
    bin: '970462',
    shortName: 'KookminHN',
    name: 'Ngân hàng Kookmin - Chi nhánh Hà Nội',
    transferSupported: true,
  },
  {
    bin: '970463',
    shortName: 'KookminHCM',
    name: 'Ngân hàng Kookmin - Chi nhánh Thành phố Hồ Chí Minh',
    transferSupported: true,
  },
];

const NAME_BY_BIN = new Map(BANKS.map((b) => [b.bin, b.shortName]));

/** Điền `bankName` còn trống từ danh mục (hóa đơn, đơn chuyển khoản cũ lưu null). BIN lạ thì giữ null, không chặn. */
export const withBankName = <
  T extends { bankBin: string; bankName: string | null },
>(
  payout: T,
): T => ({
  ...payout,
  bankName: payout.bankName ?? NAME_BY_BIN.get(payout.bankBin) ?? null,
});
