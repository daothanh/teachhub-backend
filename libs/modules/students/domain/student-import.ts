/** Kiểm tra từng dòng nhập học viên từ file (US-1.5). Thuần, không phụ thuộc Nest/Drizzle. */

export type ImportField =
  | 'fullName'
  | 'dob'
  | 'guardianPhone'
  | 'school'
  | 'schoolClass'
  | 'guardianName'
  | 'note';
export type ImportErrorCode =
  | 'REQUIRED'
  | 'INVALID_DATE'
  | 'INVALID_PHONE'
  | 'TOO_LONG'
  | 'DUPLICATE_IN_FILE';
export type ImportRowError = {
  field: ImportField;
  code: ImportErrorCode;
  message: string;
};

export type ImportRowInput = {
  row: number;
  fullName: string;
  dob?: string | null | undefined;
  school?: string | null | undefined;
  schoolClass?: string | null | undefined;
  guardianName?: string | null | undefined;
  guardianPhone?: string | null | undefined;
  note?: string | null | undefined;
};

export type CleanImportRow = {
  fullName: string;
  dob: string | null;
  school: string | null;
  schoolClass: string | null;
  note: string | null;
  guardian: { fullName: string; phone: string } | null;
};

export type ValidatedImportRow = {
  row: number;
  errors: ImportRowError[];
  /** Dữ liệu đã chuẩn hóa; chỉ có khi `errors` rỗng. */
  clean: CleanImportRow | null;
  /** Khóa nhận diện (họ tên chuẩn hóa + ngày sinh); null khi tên hoặc ngày sinh chưa hợp lệ. */
  key: string | null;
};

export const MIN_BIRTH_YEAR = 1950;
const LIMITS = {
  fullName: 120,
  school: 120,
  schoolClass: 40,
  guardianName: 120,
  note: 1000,
} as const;

/** Chuẩn hóa họ tên để so khớp: bỏ dấu, không phân biệt hoa thường, gộp khoảng trắng (như `f_unaccent` + lower). */
export const normalizeName = (v: string): string =>
  v
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/** Khóa so khớp học viên: họ tên chuẩn hóa + ngày sinh (không có ngày sinh cũng tính). */
export const identityKey = (fullName: string, dob: string | null): string =>
  `${normalizeName(fullName)}|${dob ?? ''}`;

const collapse = (v: string) => v.replace(/\s+/g, ' ').trim();

/** Bỏ khoảng trắng . - ( ); +84/84 → 0; phải là 10 số bắt đầu bằng 0. Trả null nếu sai. */
export function normalizePhone(raw: string): string | null {
  let p = raw.replace(/[\s.\-()]/g, '');
  if (p.startsWith('+84')) p = '0' + p.slice(3);
  else if (p.startsWith('84') && p.length === 11) p = '0' + p.slice(2);
  return /^0[0-9]{9}$/.test(p) ? p : null;
}

/** Nhận dd/mm/yyyy, d/m/yyyy, yyyy-mm-dd. Trả `YYYY-MM-DD` hoặc null nếu sai, tương lai, năm < 1950. */
export function parseDob(raw: string, today: string): string | null {
  const s = raw.trim();
  const m =
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s) ??
    /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (!m) return null;
  const iso = s.includes('/');
  const [y, mo, d] = iso
    ? [Number(m[3]), Number(m[2]), Number(m[1])]
    : [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d ||
    y < MIN_BIRTH_YEAR
  ) {
    return null;
  }
  const out = `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return out > today ? null : out;
}

/** Kiểm tra toàn bộ dòng: lỗi từng dòng + trùng trong file (dòng sau của cặp trùng bị lỗi). */
export function validateImportRows(
  rows: ImportRowInput[],
  today: string,
): ValidatedImportRow[] {
  const firstRowOf = new Map<string, number>();
  return rows.map((r) => {
    const errors: ImportRowError[] = [];
    const err = (field: ImportField, code: ImportErrorCode, message: string) =>
      errors.push({ field, code, message });
    const text = (
      field: Exclude<ImportField, 'dob' | 'guardianPhone' | 'fullName'>,
      v: string | null | undefined,
      label: string,
    ): string | null => {
      const t = collapse(v ?? '');
      if (!t) return null;
      if (t.length > LIMITS[field]) {
        err(
          field,
          'TOO_LONG',
          `${label} quá dài (tối đa ${LIMITS[field]} ký tự)`,
        );
        return null;
      }
      return t;
    };

    const fullName = collapse(r.fullName);
    if (!fullName) err('fullName', 'REQUIRED', 'Thiếu họ tên');
    else if (fullName.length > LIMITS.fullName) {
      err(
        'fullName',
        'TOO_LONG',
        `Họ tên quá dài (tối đa ${LIMITS.fullName} ký tự)`,
      );
    }

    let dob: string | null = null;
    let dobOk = true;
    if (r.dob != null && r.dob.trim() !== '') {
      dob = parseDob(r.dob, today);
      if (!dob) {
        dobOk = false;
        err('dob', 'INVALID_DATE', 'Ngày sinh sai (dd/mm/yyyy)');
      }
    }

    const school = text('school', r.school, 'Trường');
    const schoolClass = text('schoolClass', r.schoolClass, 'Lớp ở trường');
    const note = text('note', r.note, 'Ghi chú');
    const guardianName = text('guardianName', r.guardianName, 'Tên phụ huynh');

    let phone: string | null = null;
    if (r.guardianPhone != null && r.guardianPhone.trim() !== '') {
      phone = normalizePhone(r.guardianPhone);
      if (!phone) err('guardianPhone', 'INVALID_PHONE', 'SĐT sai định dạng');
    }

    let key: string | null = null;
    if (fullName && fullName.length <= LIMITS.fullName && dobOk) {
      key = identityKey(fullName, dob);
      const first = firstRowOf.get(key);
      if (first === undefined) firstRowOf.set(key, r.row);
      else {
        err('fullName', 'DUPLICATE_IN_FILE', `Trùng với dòng ${first}`);
      }
    }

    return {
      row: r.row,
      errors,
      key,
      clean: errors.length
        ? null
        : {
            fullName,
            dob,
            school,
            schoolClass,
            note,
            // Có SĐT mà thiếu tên → "Phụ huynh của <tên>"; có tên mà thiếu SĐT → bỏ qua (cột phone của dòng bắt buộc dùng để liên hệ/mời).
            guardian: phone
              ? { fullName: guardianName ?? `Phụ huynh của ${fullName}`, phone }
              : null,
          },
    };
  });
}
