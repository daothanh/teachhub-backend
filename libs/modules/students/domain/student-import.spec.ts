import {
  normalizePhone,
  parseDob,
  validateImportRows,
} from './student-import.js';

const TODAY = '2026-11-29';
const one = (r: Partial<Parameters<typeof validateImportRows>[0][number]>) =>
  validateImportRows([{ row: 1, fullName: 'Nguyễn An', ...r }], TODAY)[0]!;

describe('parseDob', () => {
  it.each([
    ['05/03/2012', '2012-03-05'],
    ['5/3/2012', '2012-03-05'],
    ['2012-03-05', '2012-03-05'],
    [' 29/02/2012 ', '2012-02-29'],
  ])('nhận %s', (raw, out) => expect(parseDob(raw, TODAY)).toBe(out));

  it.each(['31/02/2012', '2011-13-01', '12-03-2012', 'abc', '01/01/1949'])(
    'từ chối %s',
    (raw) => expect(parseDob(raw, TODAY)).toBeNull(),
  );

  it('không cho ngày tương lai, hôm nay vẫn được', () => {
    expect(parseDob('30/11/2026', TODAY)).toBeNull();
    expect(parseDob('29/11/2026', TODAY)).toBe('2026-11-29');
  });
});

describe('normalizePhone', () => {
  it.each([
    ['0912345678', '0912345678'],
    ['+84 912 345 678', '0912345678'],
    ['84912345678', '0912345678'],
    ['0912.345.678', '0912345678'],
    ['(091) 234-5678', '0912345678'],
  ])('%s', (raw, out) => expect(normalizePhone(raw)).toBe(out));

  it.each(['12345', '09123456789', 'abcdefghij', '+8491234'])(
    'sai: %s',
    (raw) => expect(normalizePhone(raw)).toBeNull(),
  );
});

describe('validateImportRows', () => {
  it('dòng hợp lệ đầy đủ → clean chuẩn hóa', () => {
    const r = one({
      fullName: '  Nguyễn   An ',
      dob: '5/3/2012',
      school: ' THCS A ',
      guardianName: 'Chị Lan',
      guardianPhone: '+84 912 345 678',
      note: '',
    });
    expect(r.errors).toEqual([]);
    expect(r.clean).toEqual({
      fullName: 'Nguyễn An',
      dob: '2012-03-05',
      school: 'THCS A',
      schoolClass: null,
      note: null,
      guardian: { fullName: 'Chị Lan', phone: '0912345678' },
    });
  });

  it('có SĐT thiếu tên phụ huynh → "Phụ huynh của <tên>"; có tên thiếu SĐT → không tạo', () => {
    expect(one({ guardianPhone: '0912345678' }).clean?.guardian?.fullName).toBe(
      'Phụ huynh của Nguyễn An',
    );
    expect(one({ guardianName: 'Chị Lan' }).clean?.guardian).toBeNull();
  });

  it('thiếu tên → REQUIRED', () => {
    const r = one({ fullName: '   ' });
    expect(r.errors).toEqual([
      { field: 'fullName', code: 'REQUIRED', message: 'Thiếu họ tên' },
    ]);
    expect(r.clean).toBeNull();
  });

  it('ngày sai / tương lai → INVALID_DATE; SĐT sai → INVALID_PHONE', () => {
    expect(one({ dob: '31/02/2012' }).errors[0]).toMatchObject({
      field: 'dob',
      code: 'INVALID_DATE',
    });
    expect(one({ dob: '01/01/2030' }).errors[0]?.code).toBe('INVALID_DATE');
    expect(one({ guardianPhone: '123' }).errors[0]).toMatchObject({
      field: 'guardianPhone',
      code: 'INVALID_PHONE',
    });
  });

  it('quá dài → TOO_LONG theo từng trường', () => {
    const r = one({
      fullName: 'a'.repeat(121),
      school: 'b'.repeat(121),
      schoolClass: 'c'.repeat(41),
      guardianName: 'd'.repeat(121),
      note: 'e'.repeat(1001),
    });
    expect(r.errors.map((e) => e.field)).toEqual([
      'fullName',
      'school',
      'schoolClass',
      'note',
      'guardianName',
    ]);
    expect(r.errors.every((e) => e.code === 'TOO_LONG')).toBe(true);
  });

  it('trùng trong file: cùng tên (không dấu, không hoa thường) + cùng ngày sinh → dòng sau lỗi', () => {
    const rs = validateImportRows(
      [
        { row: 5, fullName: 'Đỗ Thị Hà', dob: '01/02/2012' },
        { row: 6, fullName: 'do thi ha', dob: '2012-02-01' },
        { row: 7, fullName: 'do thi ha', dob: '2012-02-02' },
        { row: 8, fullName: 'do thi ha' },
        { row: 9, fullName: 'Do Thi Ha', dob: '' },
      ],
      TODAY,
    );
    expect(rs[0]!.errors).toEqual([]);
    expect(rs[1]!.errors).toEqual([
      {
        field: 'fullName',
        code: 'DUPLICATE_IN_FILE',
        message: 'Trùng với dòng 5',
      },
    ]);
    expect(rs[2]!.errors).toEqual([]);
    expect(rs[3]!.errors).toEqual([]);
    expect(rs[4]!.errors[0]?.message).toBe('Trùng với dòng 8');
  });
});
