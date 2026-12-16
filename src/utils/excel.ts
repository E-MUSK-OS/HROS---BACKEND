import * as XLSX from 'xlsx';

export interface ParsedExcelResult {
  headers: string[];
  rows: Array<{ rowNumber: number; values: Record<string, string> }>;
}

/**
 * Parse an Excel (.xls / .xlsx) buffer and strictly verify that its columns
 * match `expectedHeaders` with no missing or extra columns.
 */
export function parseAndValidateExcelSheet(
  buffer: Buffer,
  expectedHeaders: readonly string[]
): ParsedExcelResult {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error('The uploaded Excel file contains no worksheets.');
  }

  const sheet = workbook.Sheets[firstSheetName];
  const rawRows = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, defval: '' });

  if (!rawRows || rawRows.length === 0) {
    throw new Error('The uploaded Excel file is empty.');
  }

  const rawHeaderRow = (rawRows[0] || []).map((cell) => String(cell ?? '').trim());
  const nonEmptyHeaders = rawHeaderRow.filter((h) => h.length > 0);

  if (nonEmptyHeaders.length === 0) {
    throw new Error('The uploaded Excel file is missing a header row.');
  }

  // Check for duplicate headers
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const h of nonEmptyHeaders) {
    const key = h.toLowerCase();
    if (seen.has(key)) duplicates.push(h);
    seen.add(key);
  }
  if (duplicates.length > 0) {
    throw new Error(`Duplicate column(s) found in Excel: ${duplicates.join(', ')}`);
  }

  const expectedLowerMap = new Map<string, string>(
    expectedHeaders.map((h) => [h.toLowerCase(), h])
  );

  const missingColumns = expectedHeaders.filter(
    (h) => !seen.has(h.toLowerCase())
  );
  const extraColumns = nonEmptyHeaders.filter(
    (h) => !expectedLowerMap.has(h.toLowerCase())
  );

  if (missingColumns.length > 0 || extraColumns.length > 0) {
    const parts: string[] = [];
    if (missingColumns.length > 0) {
      parts.push(`Missing column(s): ${missingColumns.join(', ')}`);
    }
    if (extraColumns.length > 0) {
      parts.push(`Extra column(s) not allowed: ${extraColumns.join(', ')}`);
    }
    parts.push(`Required columns are exactly: ${expectedHeaders.join(', ')}`);
    throw new Error(parts.join('. '));
  }

  // Map column index -> canonical expected header name
  const colIndexToHeader = new Map<number, string>();
  rawHeaderRow.forEach((h, idx) => {
    const canonical = expectedLowerMap.get(h.toLowerCase());
    if (canonical) colIndexToHeader.set(idx, canonical);
  });

  const rows: Array<{ rowNumber: number; values: Record<string, string> }> = [];
  for (let i = 1; i < rawRows.length; i++) {
    const rowArr = rawRows[i] || [];
    const record: Record<string, string> = {};
    let hasAnyValue = false;

    for (const [colIdx, canonical] of colIndexToHeader.entries()) {
      const val = String(rowArr[colIdx] ?? '').trim();
      record[canonical] = val;
      if (val !== '') hasAnyValue = true;
    }

    if (hasAnyValue) {
      rows.push({ rowNumber: i + 1, values: record });
    }
  }

  if (rows.length === 0) {
    throw new Error('The uploaded Excel file contains headers but no data rows.');
  }

  return {
    headers: Array.from(expectedHeaders),
    rows,
  };
}

/**
 * Create an .xlsx Buffer from headers and row objects.
 */
export function buildExcelBuffer(
  sheetName: string,
  headers: readonly string[],
  rows: Array<Record<string, any>>
): Buffer {
  const worksheet = XLSX.utils.json_to_sheet(rows, { header: [...headers] });
  worksheet['!cols'] = headers.map((h) => ({
    wch: Math.max(h.length + 6, 20),
  }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
