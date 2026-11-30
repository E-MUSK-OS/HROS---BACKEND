import * as XLSX from 'xlsx';
import {
  parseBiometricExcelBuffer,
  filterParsedWorkbookByPeriod,
  mapAttendanceStatusCode,
  formatMinutesToHHMM,
  isYellowBoldCell,
} from '../services/biometricExcelParser.service';
import { normalizeDeviceEmployeeId } from '../database/ensureAttendanceSchema';

function buildTestWorkbookBuffer(bookType: 'xlsx' | 'biff8' = 'xlsx'): Buffer {
  const wb = XLSX.utils.book_new();
  const ws: XLSX.WorkSheet = {};

  const setCell = (r: number, c: number, v: string | number, s?: any) => {
    const addr = XLSX.utils.encode_cell({ r, c });
    ws[addr] = {
      t: typeof v === 'number' ? 'n' : 's',
      v,
      w: String(v),
      ...(s ? { s } : {}),
    };
  };

  // Column headers (row 0)
  setCell(0, 0, 'Attn Date');
  setCell(0, 4, 'Shift');
  setCell(0, 5, 'In Time');
  setCell(0, 6, 'In Device');
  setCell(0, 7, 'Out Time');
  setCell(0, 8, 'Out Device');
  setCell(0, 9, 'Total Hrs');
  setCell(0, 10, 'OS Hrs');
  setCell(0, 11, 'Status');

  // Employee 1 section header (row 1): EmpID 38
  setCell(1, 0, 'Name: EmpID:- 38 EmpName:- parth');
  ws['!merges'] = [{ s: { r: 1, c: 0 }, e: { r: 1, c: 3 } }];

  // Row 2: 01-Sep-2026 normal punch with OS Hrs 00:44
  setCell(2, 0, '01-Sep-2026');
  setCell(2, 4, 'GEN');
  setCell(2, 5, '09:00');
  setCell(2, 6, 'MainDoor');
  setCell(2, 7, '18:44');
  setCell(2, 8, 'MainDoor');
  setCell(2, 9, '09:44');
  setCell(2, 10, '00:44');
  setCell(2, 11, 'W');

  // Row 3 & 4: Multiple rows on 02-Sep-2026 (first IN 08:55, last OUT 19:15, repeated daily total 09:30 & OS 02:30)
  // Row 4 Out Time has Yellow fill + Bold text (Manual Punch)
  setCell(3, 0, '02-Sep-2026');
  setCell(3, 4, 'GEN');
  setCell(3, 5, '08:55');
  setCell(3, 6, 'Gate1');
  setCell(3, 7, '13:00');
  setCell(3, 8, 'Gate1');
  setCell(3, 9, '09:30');
  setCell(3, 10, '02:30');
  setCell(3, 11, 'W');

  setCell(4, 0, '02-Sep-2026');
  setCell(4, 4, 'GEN');
  setCell(4, 5, '14:00');
  setCell(4, 6, 'Gate2');
  setCell(4, 7, '19:15', {
    font: { bold: true },
    fill: { fgColor: { rgb: 'FFFFFF00' } },
  });
  setCell(4, 8, 'Manual');
  setCell(4, 9, '09:30');
  setCell(4, 10, '02:30');
  setCell(4, 11, 'W');

  // Row 5: Unmapped status code 'P' & missing OUT punch
  setCell(5, 0, '03-Sep-2026');
  setCell(5, 4, 'GEN');
  setCell(5, 5, '09:10');
  setCell(5, 6, 'Gate1');
  setCell(5, 11, 'P');

  // Employee 2 section header (row 6): Leading zero ID "0038"
  setCell(6, 0, 'Name: EmpID:- 0038 EmpName:- HEET');
  setCell(7, 0, '01-Sep-2026');
  setCell(7, 4, 'GEN');
  setCell(7, 9, '00:00');
  setCell(7, 11, 'XX');

  setCell(8, 0, '02-Sep-2026');
  setCell(8, 4, 'GEN');
  setCell(8, 5, '09:00');
  setCell(8, 7, '13:30');
  setCell(8, 9, '04:30');
  setCell(8, 11, 'HD');

  ws['!ref'] = 'A1:L9';
  XLSX.utils.book_append_sheet(wb, ws, 'DailyInOut');

  return XLSX.write(wb, { type: 'buffer', bookType, cellStyles: true }) as Buffer;
}

describe('Biometric Employee ID & Excel Parser', () => {
  test('normalizeDeviceEmployeeId preserves leading zeros and trims whitespace', () => {
    expect(normalizeDeviceEmployeeId('  0038  ')).toBe('0038');
    expect(normalizeDeviceEmployeeId('38')).toBe('38');
    expect(normalizeDeviceEmployeeId('0038')).not.toBe('38');
    expect(normalizeDeviceEmployeeId('   ')).toBeNull();
    expect(normalizeDeviceEmployeeId(null)).toBeNull();
    expect(normalizeDeviceEmployeeId(undefined)).toBeNull();
  });

  test('maps all required biometric attendance codes and flags unknown codes', () => {
    expect(mapAttendanceStatusCode('W').normalizedStatus).toBe('PRESENT');
    expect(mapAttendanceStatusCode('A').normalizedStatus).toBe('ABSENT');
    expect(mapAttendanceStatusCode('H').normalizedStatus).toBe('HOLIDAY');
    expect(mapAttendanceStatusCode('LH').normalizedStatus).toBe('LEAVE_HOLIDAY');
    expect(mapAttendanceStatusCode('HD').normalizedStatus).toBe('HALF_DAY');
    expect(mapAttendanceStatusCode('PW').normalizedStatus).toBe('PRESENT_WEEKLY_OFF');
    expect(mapAttendanceStatusCode('PH').normalizedStatus).toBe('PUBLIC_HOLIDAY');
    expect(mapAttendanceStatusCode('PHW').normalizedStatus).toBe('PUBLIC_HOLIDAY_WORKED');
    expect(mapAttendanceStatusCode('XX').normalizedStatus).toBe('WEEKLY_OFF');
    expect(mapAttendanceStatusCode('CL').normalizedStatus).toBe('CASUAL_LEAVE');
    expect(mapAttendanceStatusCode('HCL').normalizedStatus).toBe('HALF_CASUAL_LEAVE');

    const unmapped = mapAttendanceStatusCode('P');
    expect(unmapped.normalizedStatus).toBe('UNMAPPED_STATUS');
    expect(unmapped.rawStatus).toBe('P');
    expect(unmapped.isMapped).toBe(false);
  });

  test('parses employee sections, leading-zero IDs, multi-row dates without double-counting, OS Hrs, and Yellow+Bold manual punches', () => {
    const buffer = buildTestWorkbookBuffer('xlsx');
    const parsed = parseBiometricExcelBuffer(buffer);

    expect(parsed.detectedMonth).toBe(9);
    expect(parsed.detectedYear).toBe(2026);
    expect(parsed.employees).toHaveLength(2);

    const emp38 = parsed.employees[0];
    expect(emp38.deviceEmployeeId).toBe('38');
    expect(emp38.sheetEmployeeName).toBe('parth');
    expect(emp38.records).toHaveLength(3);

    // Day 1: 09:44 worked, 00:44 OS Hrs
    expect(emp38.records[0].totalMinutes).toBe(584);
    expect(emp38.records[0].overtimeMinutes).toBe(44);
    expect(emp38.records[0].overtimeHrsFormatted).toBe('00:44');
    expect(emp38.records[0].isManualPunch).toBe(false);

    // Day 2: Multiple rows consolidated cleanly (first IN 08:55, last OUT 19:15, no double counting!)
    const day2 = emp38.records[1];
    expect(day2.rowCountForDate).toBe(2);
    expect(day2.inTime).toBe('08:55');
    expect(day2.inDevice).toBe('Gate1');
    expect(day2.outTime).toBe('19:15');
    expect(day2.outDevice).toBe('Manual');
    expect(day2.totalMinutes).toBe(570); // 09:30 once, NOT 19:00
    expect(day2.overtimeMinutes).toBe(150); // 02:30 once, NOT 05:00
    // Note: SheetJS CE XLSX.write strips cell.s on write; isYellowBoldCell is verified directly below.

    // Day 3: Unmapped status 'P'
    const day3 = emp38.records[2];
    expect(day3.rawStatus).toBe('P');
    expect(day3.normalizedStatus).toBe('UNMAPPED_STATUS');
    expect(day3.needsReview).toBe(true);

    // Summary totals for EmpID 38: 584 + 570 = 1154 mins; OT: 44 + 150 = 194 mins = 03:14
    expect(emp38.summary.totalWorkedMinutes).toBe(1154);
    expect(emp38.summary.totalOvertimeMinutes).toBe(194);
    expect(emp38.summary.totalOvertimeFormatted).toBe('03:14');

    // Employee 2: "0038" must stay "0038"
    const emp0038 = parsed.employees[1];
    expect(emp0038.deviceEmployeeId).toBe('0038');
    expect(emp0038.sheetEmployeeName).toBe('HEET');
    expect(emp0038.summary.weeklyOffDays).toBe(1);
    expect(emp0038.summary.halfDays).toBe(1);
  });

  test('parses legacy BIFF8 .xls workbooks cleanly', () => {
    const xlsBuffer = buildTestWorkbookBuffer('biff8');
    const parsed = parseBiometricExcelBuffer(xlsBuffer);

    expect(parsed.employees).toHaveLength(2);
    expect(parsed.employees[0].deviceEmployeeId).toBe('38');
    expect(parsed.employees[1].deviceEmployeeId).toBe('0038');
    expect(parsed.employees[0].summary.totalOvertimeMinutes).toBe(194);
  });

  test('isYellowBoldCell requires BOTH yellow background and bold text', () => {
    expect(
      isYellowBoldCell({
        t: 's',
        v: '10:00',
        s: { font: { bold: true }, fill: { fgColor: { rgb: 'FFFF00' } } },
      })
    ).toBe(true);

    // Yellow without bold -> false
    expect(
      isYellowBoldCell({
        t: 's',
        v: '10:00',
        s: { font: { bold: false }, fill: { fgColor: { rgb: 'FFFF00' } } },
      })
    ).toBe(false);

    // Bold without yellow -> false
    expect(
      isYellowBoldCell({
        t: 's',
        v: '10:00',
        s: { font: { bold: true }, fill: { fgColor: { rgb: 'FFFFFF' } } },
      })
    ).toBe(false);
  });

  test('formatMinutesToHHMM formats durations accurately', () => {
    expect(formatMinutesToHHMM(0)).toBe('00:00');
    expect(formatMinutesToHHMM(44)).toBe('00:44');
    expect(formatMinutesToHHMM(150)).toBe('02:30');
  });

  test('parses attendance rows when Attn Date is in Column B or C (Column A blank) and supports DD/MM/YY', () => {
    const wb = XLSX.utils.book_new();
    const ws: XLSX.WorkSheet = {};
    const setCell = (r: number, c: number, v: string) => {
      ws[XLSX.utils.encode_cell({ r, c })] = { t: 's', v, w: v };
    };

    setCell(0, 1, 'Attn Date');
    setCell(0, 4, 'Shift');
    setCell(0, 5, 'In Time');
    setCell(0, 7, 'Out Time');
    setCell(0, 9, 'Total Hrs');
    setCell(0, 10, 'OS Hrs');
    setCell(0, 11, 'Status');

    setCell(1, 0, 'Name: EmpID:- 38 EmpName:- Parth');
    setCell(2, 1, '01/10/26'); // Column B, 2-digit year
    setCell(2, 4, 'GEN');
    setCell(2, 5, '09:05');
    setCell(2, 7, '18:35');
    setCell(2, 9, '09:30');
    setCell(2, 10, '00:30');
    setCell(2, 11, 'W');

    setCell(3, 2, '02-10-2026 00:00:00'); // Column C, with timestamp suffix
    setCell(3, 4, 'GEN');
    setCell(3, 9, '00:00');
    setCell(3, 10, '00:00');
    setCell(3, 11, 'A');

    ws['!ref'] = 'A1:L4';
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' }) as Buffer;

    const parsed = parseBiometricExcelBuffer(buf);
    expect(parsed.employees).toHaveLength(1);
    expect(parsed.employees[0].records).toHaveLength(2);
    expect(parsed.employees[0].records[0].attendanceDate).toBe('2026-10-01');
    expect(parsed.employees[0].records[0].totalMinutes).toBe(570);
    expect(parsed.employees[0].records[0].overtimeMinutes).toBe(30);
    expect(parsed.employees[0].records[1].attendanceDate).toBe('2026-10-02');
    expect(parsed.employees[0].records[1].normalizedStatus).toBe('ABSENT');
  });

  test('detects multiple months in a single sheet and filters strictly to target month only', () => {
    const wb = XLSX.utils.book_new();
    const ws: XLSX.WorkSheet = {};
    const setCell = (r: number, c: number, v: string) => {
      ws[XLSX.utils.encode_cell({ r, c })] = { t: 's', v, w: v };
    };

    setCell(0, 0, 'Attn Date');
    setCell(0, 4, 'Shift');
    setCell(0, 5, 'In Time');
    setCell(0, 7, 'Out Time');
    setCell(0, 9, 'Total Hrs');
    setCell(0, 10, 'OS Hrs');
    setCell(0, 11, 'Status');

    setCell(1, 0, 'Name: EmpID:- 38 EmpName:- Parth');
    // August row
    setCell(2, 0, '15-Aug-2026');
    setCell(2, 9, '08:00');
    setCell(2, 10, '01:00');
    setCell(2, 11, 'W');
    // September row
    setCell(3, 0, '10-Sep-2026');
    setCell(3, 9, '09:00');
    setCell(3, 10, '00:30');
    setCell(3, 11, 'W');
    // October rows
    setCell(4, 0, '01-Oct-2026');
    setCell(4, 9, '09:30');
    setCell(4, 10, '00:45');
    setCell(4, 11, 'W');
    setCell(5, 0, '02-Oct-2026');
    setCell(5, 9, '08:30');
    setCell(5, 10, '00:15');
    setCell(5, 11, 'W');

    ws['!ref'] = 'A1:L6';
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' }) as Buffer;

    const parsed = parseBiometricExcelBuffer(buf);
    expect(parsed.availablePeriods).toEqual([
      { month: 8, year: 2026, recordCount: 1 },
      { month: 9, year: 2026, recordCount: 1 },
      { month: 10, year: 2026, recordCount: 2 },
    ]);

    const octOnly = filterParsedWorkbookByPeriod(parsed, 10, 2026);
    expect(octOnly.filteredOutRecordsCount).toBe(2);
    expect(octOnly.employees).toHaveLength(1);
    expect(octOnly.employees[0].records.map((r) => r.attendanceDate)).toEqual([
      '2026-10-01',
      '2026-10-02',
    ]);
    expect(octOnly.employees[0].summary.totalDays).toBe(2);
    expect(octOnly.employees[0].summary.totalWorkedMinutes).toBe(1080); // 09:30 + 08:30 = 18:00
    expect(octOnly.employees[0].summary.totalOvertimeMinutes).toBe(60); // 00:45 + 00:15 = 01:00
  });
});
