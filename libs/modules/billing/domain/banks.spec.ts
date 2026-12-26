import { BANKS, withBankName } from './banks.js';

describe('danh mục ngân hàng', () => {
  it('BIN đúng 6 chữ số, không trùng; đủ tên, Unicode NFC', () => {
    expect(BANKS).toHaveLength(77);
    expect(new Set(BANKS.map((b) => b.bin)).size).toBe(BANKS.length);
    for (const b of BANKS) {
      expect(b.bin).toMatch(/^\d{6}$/);
      expect(b.shortName && b.name).toBeTruthy();
      expect(b.name).toBe(b.name.normalize('NFC')); // app tìm theo tên
    }
  });

  it('transferSupported theo nguồn: 49 mục true; mục false vẫn tra được tên', () => {
    expect(BANKS.filter((b) => b.transferSupported)).toHaveLength(49);
    const off = BANKS.find((b) => !b.transferSupported)!;
    expect(withBankName({ bankBin: off.bin, bankName: null }).bankName).toBe(
      off.shortName,
    );
  });

  it('điền tên còn trống; giữ tên đã có; BIN lạ vẫn null', () => {
    const of = (bankBin: string, bankName: string | null) =>
      withBankName({ bankBin, bankName, accountNo: '000000' });
    expect(of('970436', null)).toEqual({
      bankBin: '970436',
      bankName: 'Vietcombank',
      accountNo: '000000',
    });
    expect(of('970436', 'Tên đã chụp').bankName).toBe('Tên đã chụp');
    expect(of('000000', null).bankName).toBeNull();
  });
});
