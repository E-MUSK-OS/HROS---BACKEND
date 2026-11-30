"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.formatMinutesToHHMM = formatMinutesToHHMM;
exports.recomputeEmployeeSummary = recomputeEmployeeSummary;
exports.filterParsedWorkbookByPeriod = filterParsedWorkbookByPeriod;
exports.mapAttendanceStatusCode = mapAttendanceStatusCode;
exports.isYellowBoldCell = isYellowBoldCell;
exports.parseBiometricExcelBuffer = parseBiometricExcelBuffer;
const XLSX = __importStar(require("xlsx"));
const STATUS_CODE_MAP = {
    W: 'PRESENT',
    A: 'ABSENT',
    H: 'HOLIDAY',
    LH: 'LEAVE_HOLIDAY',
    HD: 'HALF_DAY',
    PW: 'PRESENT_WEEKLY_OFF',
    PH: 'PUBLIC_HOLIDAY',
    PHW: 'PUBLIC_HOLIDAY_WORKED',
    XX: 'WEEKLY_OFF',
    CL: 'CASUAL_LEAVE',
    HCL: 'HALF_CASUAL_LEAVE',
};
const WORKING_STATUS_CODES = new Set(['W', 'PW', 'PHW', 'HD', 'HCL']);
const MONTH_NAME_MAP = {
    jan: 1,
    january: 1,
    feb: 2,
    february: 2,
    mar: 3,
    march: 3,
    apr: 4,
    april: 4,
    may: 5,
    jun: 6,
    june: 6,
    jul: 7,
    july: 7,
    aug: 8,
    august: 8,
    sep: 9,
    sept: 9,
    september: 9,
    oct: 10,
    october: 10,
    nov: 11,
    november: 11,
    dec: 12,
    december: 12,
};
function formatMinutesToHHMM(totalMinutes) {
    const safe = Math.max(0, Math.round(totalMinutes));
    const hours = Math.floor(safe / 60);
    const mins = safe % 60;
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}
function recomputeEmployeeSummary(records) {
    let presentDays = 0;
    let absentDays = 0;
    let halfDays = 0;
    let weeklyOffDays = 0;
    let holidayDays = 0;
    let casualLeaveDays = 0;
    let workedOnOffOrHolidayDays = 0;
    let unmappedStatusDays = 0;
    let manualPunchCount = 0;
    let missingOutCount = 0;
    let missingInCount = 0;
    let flaggedRowsCount = 0;
    let totalWorkedMinutes = 0;
    let totalOvertimeMinutes = 0;
    for (const rec of records) {
        totalWorkedMinutes += rec.totalMinutes;
        totalOvertimeMinutes += rec.overtimeMinutes;
        if (rec.isManualPunch)
            manualPunchCount++;
        if (rec.missingOutPunch)
            missingOutCount++;
        if (rec.missingInPunch)
            missingInCount++;
        if (rec.needsReview)
            flaggedRowsCount++;
        switch (rec.normalizedStatus) {
            case 'PRESENT':
                presentDays++;
                break;
            case 'ABSENT':
                absentDays++;
                break;
            case 'HALF_DAY':
            case 'HALF_CASUAL_LEAVE':
                halfDays++;
                break;
            case 'WEEKLY_OFF':
                weeklyOffDays++;
                break;
            case 'HOLIDAY':
            case 'PUBLIC_HOLIDAY':
            case 'LEAVE_HOLIDAY':
                holidayDays++;
                break;
            case 'CASUAL_LEAVE':
                casualLeaveDays++;
                break;
            case 'PRESENT_WEEKLY_OFF':
            case 'PUBLIC_HOLIDAY_WORKED':
                workedOnOffOrHolidayDays++;
                break;
            case 'UNMAPPED_STATUS':
                unmappedStatusDays++;
                break;
        }
    }
    return {
        totalDays: records.length,
        presentDays,
        absentDays,
        halfDays,
        weeklyOffDays,
        holidayDays,
        casualLeaveDays,
        workedOnOffOrHolidayDays,
        unmappedStatusDays,
        manualPunchCount,
        missingOutCount,
        missingInCount,
        flaggedRowsCount,
        totalWorkedMinutes,
        totalWorkedFormatted: formatMinutesToHHMM(totalWorkedMinutes),
        totalOvertimeMinutes,
        totalOvertimeFormatted: formatMinutesToHHMM(totalOvertimeMinutes),
    };
}
function filterParsedWorkbookByPeriod(parsed, targetMonth, targetYear) {
    let filteredOutRecordsCount = 0;
    const employees = [];
    for (const emp of parsed.employees) {
        const matchingRecords = emp.records.filter((r) => r.month === targetMonth && r.year === targetYear);
        filteredOutRecordsCount += emp.records.length - matchingRecords.length;
        if (matchingRecords.length > 0) {
            employees.push({
                ...emp,
                records: matchingRecords,
                summary: recomputeEmployeeSummary(matchingRecords),
            });
        }
    }
    return { employees, filteredOutRecordsCount };
}
function mapAttendanceStatusCode(rawCode) {
    const cleaned = String(rawCode || '').trim().toUpperCase();
    if (!cleaned) {
        return { rawStatus: '', normalizedStatus: 'UNMAPPED_STATUS', isMapped: false };
    }
    const mapped = STATUS_CODE_MAP[cleaned];
    if (mapped) {
        return { rawStatus: cleaned, normalizedStatus: mapped, isMapped: true };
    }
    return { rawStatus: cleaned, normalizedStatus: 'UNMAPPED_STATUS', isMapped: false };
}
/**
 * Checks whether a SheetJS cell style represents a Yellow fill + Bold font.
 * Supports both OOXML (.xlsx) RGB colors and BIFF8 (.xls) palette/RGB colors.
 */
function isYellowBoldCell(cell) {
    if (!cell || !cell.s)
        return false;
    const style = cell.s;
    // If font metadata is present, require bold === true.
    // Note: SheetJS CE omits style.font on some workbooks while preserving fill colors.
    const hasFontMeta = style?.font !== undefined || style?.bold !== undefined;
    const isBold = hasFontMeta ? Boolean(style?.font?.bold || style?.bold) : true;
    if (!isBold)
        return false;
    const fill = style?.fill || style;
    const candidates = [
        fill?.fgColor,
        fill?.bgColor,
        style?.fgColor,
        style?.bgColor,
    ].filter(Boolean);
    for (const colorObj of candidates) {
        const rgbRaw = typeof colorObj === 'string' ? colorObj : colorObj?.rgb;
        if (typeof rgbRaw === 'string') {
            const hex = rgbRaw.replace(/^#/, '').toUpperCase();
            const rgbHex = hex.length === 8 ? hex.slice(2) : hex;
            if (/^[0-9A-F]{6}$/.test(rgbHex)) {
                const r = parseInt(rgbHex.slice(0, 2), 16);
                const g = parseInt(rgbHex.slice(2, 4), 16);
                const b = parseInt(rgbHex.slice(4, 6), 16);
                // Yellow / warm amber highlight: high R & G, relatively low B
                if (r >= 200 && g >= 180 && b <= 145) {
                    return true;
                }
            }
        }
        // BIFF8 standard yellow palette indices: 6 (Yellow), 13 (Yellow), 27 (Light Yellow), 34, 43, 51
        const indexed = typeof colorObj === 'object' ? colorObj?.indexed : undefined;
        if (typeof indexed === 'number' && [6, 13, 27, 34, 43, 51].includes(indexed)) {
            return true;
        }
    }
    return false;
}
function getCellText(ws, rowIdx, colIdx, mergeMap) {
    const addr = XLSX.utils.encode_cell({ r: rowIdx, c: colIdx });
    const directCell = ws[addr];
    const cell = directCell ?? mergeMap.get(addr);
    if (!cell)
        return { text: '', cell: undefined };
    if (cell.t === 'd' && cell.v instanceof Date && !isNaN(cell.v.getTime())) {
        const y = cell.v.getUTCFullYear();
        const m = String(cell.v.getUTCMonth() + 1).padStart(2, '0');
        const d = String(cell.v.getUTCDate()).padStart(2, '0');
        return { text: `${y}-${m}-${d}`, cell };
    }
    const formatted = cell.w !== undefined && cell.w !== null ? String(cell.w) : String(cell.v ?? '');
    return { text: formatted.trim(), cell };
}
function parseEmployeeHeaderRow(rowTexts) {
    const uniqueTexts = [];
    for (const raw of rowTexts) {
        const t = raw.replace(/\s+/g, ' ').trim();
        if (t && uniqueTexts[uniqueTexts.length - 1] !== t) {
            uniqueTexts.push(t);
        }
    }
    const combined = uniqueTexts.join(' ').trim();
    if (!combined)
        return null;
    // Matches patterns like:
    // "Name: EmpID:- 38 EmpName:- parth"
    // "EmpID:- 0038 EmpName:- HEET"
    // "Emp ID: EMP-101 Emp Name: John Doe"
    const idMatch = combined.match(/Emp\s*ID\s*[:=\-]+\s*([A-Za-z0-9_-]+)/i);
    if (!idMatch)
        return null;
    const deviceEmployeeId = idMatch[1].trim();
    if (!deviceEmployeeId)
        return null;
    const nameMatch = combined.match(/Emp\s*Name\s*[:=\-]+\s*(.+)$/i);
    const sheetEmployeeName = nameMatch ? nameMatch[1].trim() : '';
    return { deviceEmployeeId, sheetEmployeeName };
}
function parseAttendanceDate(rawText, cell) {
    // 1. Date object directly
    if (cell && cell.v instanceof Date && !isNaN(cell.v.getTime())) {
        const y = cell.v.getUTCFullYear();
        const m = cell.v.getUTCMonth() + 1;
        const d = cell.v.getUTCDate();
        return {
            isoDate: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
            month: m,
            year: y,
        };
    }
    // 2. Excel serial date number
    if (cell && cell.t === 'n' && typeof cell.v === 'number' && cell.v > 20000 && cell.v < 90000) {
        const parsed = XLSX.SSF.parse_date_code(cell.v);
        if (parsed && parsed.y && parsed.m && parsed.d) {
            return {
                isoDate: `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`,
                month: parsed.m,
                year: parsed.y,
            };
        }
    }
    // Strip optional trailing time component (e.g. "01/09/2026 00:00:00" or "2026-09-01T00:00:00Z")
    const text = rawText.trim().replace(/[T\s]+\d{1,2}:\d{2}(:\d{2})?(\.\d+)?Z?$/i, '').trim();
    if (!text)
        return null;
    // 3. YYYY-MM-DD
    const ymd = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (ymd) {
        const y = Number(ymd[1]);
        const m = Number(ymd[2]);
        const d = Number(ymd[3]);
        if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
            return { isoDate: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, month: m, year: y };
        }
    }
    // 4. DD-MMM-YYYY or DD MMM YY (e.g. 01-Sep-2026, 01/Sep/26)
    const dMonY = text.match(/^(\d{1,2})[-\s/,]+([A-Za-z]{3,9})[-\s/,]+(\d{2,4})$/);
    if (dMonY) {
        const d = Number(dMonY[1]);
        const m = MONTH_NAME_MAP[dMonY[2].toLowerCase()];
        let y = Number(dMonY[3]);
        if (y < 100)
            y += 2000;
        if (m && d >= 1 && d <= 31) {
            return { isoDate: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, month: m, year: y };
        }
    }
    // 5. DD/MM/YYYY, DD-MM-YYYY, DD/MM/YY, DD-MM-YY
    const dmy = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
    if (dmy) {
        let p1 = Number(dmy[1]);
        let p2 = Number(dmy[2]);
        let y = Number(dmy[3]);
        if (y < 100)
            y += 2000;
        // Default DD/MM/YYYY; if middle > 12 (US MM/DD/YYYY), swap cleanly
        let d = p1;
        let m = p2;
        if (m > 12 && d <= 12) {
            m = p1;
            d = p2;
        }
        if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
            return { isoDate: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, month: m, year: y };
        }
    }
    return null;
}
function parseDurationMinutes(rawText, cell) {
    // Handle numeric Excel time fraction (e.g. 0.030555... = 44 mins, 0.40555... = 09:44)
    if (cell && cell.t === 'n' && typeof cell.v === 'number' && !Number.isNaN(cell.v)) {
        const val = cell.v;
        if (val >= 0 && val < 5) {
            const totalMins = Math.round(val * 24 * 60);
            return { minutes: totalMins, formatted: formatMinutesToHHMM(totalMins) };
        }
    }
    const text = rawText.trim();
    if (!text || text === '-' || text === '--' || text === '0') {
        return { minutes: 0, formatted: '00:00' };
    }
    // HH:MM or HH:MM:SS
    const hmMatch = text.match(/^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?$/);
    if (hmMatch) {
        const hrs = Number(hmMatch[1]);
        const mins = Number(hmMatch[2]);
        const secs = hmMatch[3] ? Number(hmMatch[3]) : 0;
        const totalMins = hrs * 60 + mins + (secs >= 30 ? 1 : 0);
        return { minutes: totalMins, formatted: formatMinutesToHHMM(totalMins) };
    }
    // Decimal hours fallback (e.g. "9.5")
    const dec = Number(text);
    if (!Number.isNaN(dec) && dec >= 0) {
        const totalMins = Math.round(dec * 60);
        return { minutes: totalMins, formatted: formatMinutesToHHMM(totalMins) };
    }
    return { minutes: 0, formatted: '00:00' };
}
function normalizeTimeText(rawText, cell) {
    const text = rawText.trim();
    if (!text || text === '-' || text === '--') {
        if (cell && cell.t === 'n' && typeof cell.v === 'number' && cell.v > 0 && cell.v < 1) {
            return formatMinutesToHHMM(Math.round(cell.v * 24 * 60));
        }
        return null;
    }
    return text;
}
function compareTimeStrings(a, b) {
    const toMins = (t) => {
        const m = t.match(/^(\d{1,2}):(\d{2})/);
        if (!m)
            return null;
        return Number(m[1]) * 60 + Number(m[2]);
    };
    const ma = toMins(a);
    const mb = toMins(b);
    if (ma !== null && mb !== null)
        return ma - mb;
    return a.localeCompare(b);
}
/**
 * Parses a biometric Daily In/Out Excel (.xls or .xlsx) buffer.
 */
function parseBiometricExcelBuffer(buffer) {
    const wb = XLSX.read(buffer, {
        type: 'buffer',
        cellStyles: true,
        cellDates: true,
        cellNF: true,
        raw: false,
    });
    if (!wb.SheetNames || wb.SheetNames.length === 0) {
        throw new Error('The uploaded Excel file contains no worksheets.');
    }
    // Prefer a sheet that has attendance markers, otherwise first sheet
    let sheetName = wb.SheetNames[0];
    for (const candidate of wb.SheetNames) {
        const s = wb.Sheets[candidate];
        const csvPreview = XLSX.utils.sheet_to_csv(s).slice(0, 4000);
        if (/Emp\s*ID|Attn\s*Date|OS\s*Hrs/i.test(csvPreview)) {
            sheetName = candidate;
            break;
        }
    }
    const ws = wb.Sheets[sheetName];
    const ref = ws['!ref'];
    if (!ref) {
        throw new Error('The selected worksheet is empty.');
    }
    const range = XLSX.utils.decode_range(ref);
    // Build merge lookup map so merged cells resolve cleanly
    const mergeMap = new Map();
    for (const merge of ws['!merges'] || []) {
        const topLeftAddr = XLSX.utils.encode_cell({ r: merge.s.r, c: merge.s.c });
        const topLeftCell = ws[topLeftAddr];
        if (!topLeftCell)
            continue;
        for (let r = merge.s.r; r <= merge.e.r; r++) {
            for (let c = merge.s.c; c <= merge.e.c; c++) {
                const addr = XLSX.utils.encode_cell({ r, c });
                if (!ws[addr]) {
                    mergeMap.set(addr, topLeftCell);
                }
            }
        }
    }
    const sections = [];
    let currentSection = null;
    let unassociatedRowsCount = 0;
    const parseWarnings = [];
    const monthYearCounts = new Map();
    const maxCol = Math.max(range.e.c, 12);
    // Dynamic column mapping (defaults match Daily In Out With Device Name.xls: A-D date, E-L fields)
    const colMap = {
        dateCols: [0, 1, 2, 3],
        shift: 4,
        inTime: 5,
        inDevice: 6,
        outTime: 7,
        outDevice: 8,
        totalHrs: 9,
        osHrs: 10,
        status: 11,
    };
    const detectColumnHeaderRow = (rowTexts) => {
        const norm = rowTexts.map((t) => t.toLowerCase().replace(/\s+/g, ' ').trim());
        const hasDate = norm.some((t) => /^(attn\s*date|att\s*date|date)$/.test(t));
        const hasTimeOrStatus = norm.some((t) => /^(in\s*time|out\s*time|total\s*hrs|os\s*hrs|status)$/.test(t));
        if (!hasDate && !hasTimeOrStatus)
            return false;
        if (!norm.some((t) => /^(in\s*time|out\s*time|status)$/.test(t)))
            return false;
        const detectedDateCols = [];
        norm.forEach((t, idx) => {
            if (/^(attn\s*date|att\s*date|date)$/.test(t))
                detectedDateCols.push(idx);
            else if (/^shift$/.test(t))
                colMap.shift = idx;
            else if (/^in\s*time$/.test(t))
                colMap.inTime = idx;
            else if (/^in\s*device$/.test(t))
                colMap.inDevice = idx;
            else if (/^out\s*time$/.test(t))
                colMap.outTime = idx;
            else if (/^out\s*device$/.test(t))
                colMap.outDevice = idx;
            else if (/^(total\s*hrs|work\s*hrs)$/.test(t))
                colMap.totalHrs = idx;
            else if (/^(os\s*hrs|ot\s*hrs|overtime)$/.test(t))
                colMap.osHrs = idx;
            else if (/^status$/.test(t))
                colMap.status = idx;
        });
        if (detectedDateCols.length > 0) {
            // Include all columns up to shift-1 in case date is merged or placed in A..D
            const preShiftCols = [];
            for (let c = 0; c < Math.max(colMap.shift, detectedDateCols[0] + 1); c++) {
                preShiftCols.push(c);
            }
            colMap.dateCols = preShiftCols;
        }
        return true;
    };
    for (let r = range.s.r; r <= range.e.r; r++) {
        const rowTexts = [];
        for (let c = 0; c <= maxCol; c++) {
            rowTexts.push(getCellText(ws, r, c, mergeMap).text);
        }
        // 1. Check if this row is an Employee section header (e.g. "Name: EmpID:- 38 EmpName:- parth")
        const header = parseEmployeeHeaderRow(rowTexts);
        if (header) {
            currentSection = {
                deviceEmployeeId: header.deviceEmployeeId,
                sheetEmployeeName: header.sheetEmployeeName,
                headerRowNumber: r + 1,
                eventsByDate: new Map(),
            };
            sections.push(currentSection);
            continue;
        }
        // 2. Check if this row is a column header row (updates colMap dynamically if needed)
        if (detectColumnHeaderRow(rowTexts)) {
            continue;
        }
        // 3. Skip summary/footer rows and find attendance date across A..D (or pre-Shift columns)
        const firstNonEmptyDateText = colMap.dateCols.map((c) => rowTexts[c]).find(Boolean) || '';
        if (!firstNonEmptyDateText || /^(attn\s*date|date|total|grand\s*total|summary|report)/i.test(firstNonEmptyDateText)) {
            continue;
        }
        let parsedDate = null;
        for (const dateCol of colMap.dateCols) {
            const cellInfo = getCellText(ws, r, dateCol, mergeMap);
            if (!cellInfo.text && !cellInfo.cell)
                continue;
            parsedDate = parseAttendanceDate(cellInfo.text, cellInfo.cell);
            if (parsedDate)
                break;
        }
        if (!parsedDate) {
            continue;
        }
        if (!currentSection) {
            unassociatedRowsCount++;
            continue;
        }
        const myKey = `${parsedDate.year}-${parsedDate.month}`;
        monthYearCounts.set(myKey, (monthYearCounts.get(myKey) || 0) + 1);
        const colE = getCellText(ws, r, colMap.shift, mergeMap); // Shift
        const colF = getCellText(ws, r, colMap.inTime, mergeMap); // In Time
        const colG = getCellText(ws, r, colMap.inDevice, mergeMap); // In Device
        const colH = getCellText(ws, r, colMap.outTime, mergeMap); // Out Time
        const colI = getCellText(ws, r, colMap.outDevice, mergeMap); // Out Device
        const colJ = getCellText(ws, r, colMap.totalHrs, mergeMap); // Total Hrs
        const colK = getCellText(ws, r, colMap.osHrs, mergeMap); // OS Hrs
        const colL = getCellText(ws, r, colMap.status, mergeMap); // Status
        const inTime = normalizeTimeText(colF.text, colF.cell);
        const outTime = normalizeTimeText(colH.text, colH.cell);
        const totalDur = parseDurationMinutes(colJ.text, colJ.cell);
        const osDur = parseDurationMinutes(colK.text, colK.cell);
        const statusInfo = mapAttendanceStatusCode(colL.text);
        const manualPunchFields = [];
        if (inTime && isYellowBoldCell(colF.cell)) {
            manualPunchFields.push('inTime');
        }
        if (outTime && isYellowBoldCell(colH.cell)) {
            manualPunchFields.push('outTime');
        }
        const event = {
            rowNumber: r + 1,
            shift: colE.text || null,
            inTime,
            inDevice: colG.text || null,
            outTime,
            outDevice: colI.text || null,
            totalMinutes: totalDur.minutes,
            totalHrsFormatted: totalDur.formatted,
            overtimeMinutes: osDur.minutes,
            overtimeHrsFormatted: osDur.formatted,
            rawStatus: statusInfo.rawStatus || 'UNKNOWN',
            normalizedStatus: statusInfo.normalizedStatus,
            isManualPunch: manualPunchFields.length > 0,
            manualPunchFields,
        };
        const existingList = currentSection.eventsByDate.get(parsedDate.isoDate) || [];
        existingList.push(event);
        currentSection.eventsByDate.set(parsedDate.isoDate, existingList);
    }
    if (unassociatedRowsCount > 0) {
        parseWarnings.push(`${unassociatedRowsCount} attendance row(s) appeared before any Employee section header and were skipped.`);
    }
    // Determine dominant month & year in the sheet
    let detectedMonth = null;
    let detectedYear = null;
    let bestCount = -1;
    for (const [key, count] of monthYearCounts.entries()) {
        if (count > bestCount) {
            bestCount = count;
            const [y, m] = key.split('-').map(Number);
            detectedYear = y;
            detectedMonth = m;
        }
    }
    // Collapse punch events per date for each employee without double-counting totals
    const employees = sections.map((sec) => {
        const records = [];
        const sortedDates = Array.from(sec.eventsByDate.keys()).sort();
        for (const isoDate of sortedDates) {
            const events = sec.eventsByDate.get(isoDate);
            const [y, m] = isoDate.split('-').map(Number);
            // First valid IN punch & last valid OUT punch
            const validIns = events.filter((e) => Boolean(e.inTime));
            const validOuts = events.filter((e) => Boolean(e.outTime));
            validIns.sort((a, b) => compareTimeStrings(a.inTime, b.inTime));
            validOuts.sort((a, b) => compareTimeStrings(a.outTime, b.outTime));
            const firstInEvent = validIns[0] || null;
            const lastOutEvent = validOuts[validOuts.length - 1] || null;
            // Avoid double-counting repeated daily Total Hrs and OS Hrs across multiple rows
            const nonZeroTotals = events.map((e) => e.totalMinutes).filter((v) => v > 0);
            const nonZeroOts = events.map((e) => e.overtimeMinutes).filter((v) => v > 0);
            const distinctTotals = new Set(nonZeroTotals);
            const distinctOts = new Set(nonZeroOts);
            const totalMinutes = nonZeroTotals.length > 0 ? Math.max(...nonZeroTotals) : 0;
            const overtimeMinutes = nonZeroOts.length > 0 ? Math.max(...nonZeroOts) : 0;
            // Pick primary status (prefer last non-empty mapped status, else last status)
            const primaryEvent = events[events.length - 1];
            const rawStatus = primaryEvent.rawStatus;
            const normalizedStatus = primaryEvent.normalizedStatus;
            const manualSet = new Set();
            for (const e of events) {
                for (const f of e.manualPunchFields)
                    manualSet.add(f);
            }
            const manualPunchFields = Array.from(manualSet);
            const isManualPunch = manualPunchFields.length > 0;
            const isWorkingStatus = WORKING_STATUS_CODES.has(rawStatus);
            const missingInPunch = isWorkingStatus && !firstInEvent?.inTime;
            const missingOutPunch = isWorkingStatus && !lastOutEvent?.outTime;
            const reviewReasons = [];
            if (normalizedStatus === 'UNMAPPED_STATUS') {
                reviewReasons.push(`Unmapped status code "${rawStatus}"`);
            }
            if (missingInPunch) {
                reviewReasons.push('Missing IN punch');
            }
            if (missingOutPunch) {
                reviewReasons.push('Missing OUT punch');
            }
            if (events.length > 1 && (distinctTotals.size > 1 || distinctOts.size > 1)) {
                reviewReasons.push(`Multiple punch rows (${events.length}) with differing totals`);
            }
            records.push({
                attendanceDate: isoDate,
                month: m,
                year: y,
                shift: firstInEvent?.shift || primaryEvent.shift || null,
                inTime: firstInEvent?.inTime || null,
                inDevice: firstInEvent?.inDevice || null,
                outTime: lastOutEvent?.outTime || null,
                outDevice: lastOutEvent?.outDevice || null,
                totalMinutes,
                totalHrsFormatted: formatMinutesToHHMM(totalMinutes),
                overtimeMinutes,
                overtimeHrsFormatted: formatMinutesToHHMM(overtimeMinutes),
                rawStatus,
                normalizedStatus,
                isManualPunch,
                manualPunchFields,
                missingInPunch,
                missingOutPunch,
                punchEvents: events,
                rowCountForDate: events.length,
                needsReview: reviewReasons.length > 0,
                reviewReason: reviewReasons.length > 0 ? reviewReasons.join('; ') : null,
            });
        }
        return {
            deviceEmployeeId: sec.deviceEmployeeId,
            sheetEmployeeName: sec.sheetEmployeeName,
            headerRowNumber: sec.headerRowNumber,
            records,
            summary: recomputeEmployeeSummary(records),
        };
    });
    const periodCounts = new Map();
    for (const emp of employees) {
        for (const rec of emp.records) {
            const key = `${rec.year}-${String(rec.month).padStart(2, '0')}`;
            const existing = periodCounts.get(key);
            if (existing) {
                existing.recordCount += 1;
            }
            else {
                periodCounts.set(key, { month: rec.month, year: rec.year, recordCount: 1 });
            }
        }
    }
    const availablePeriods = Array.from(periodCounts.values()).sort((a, b) => a.year !== b.year ? a.year - b.year : a.month - b.month);
    return {
        sheetName,
        detectedMonth,
        detectedYear,
        availablePeriods,
        employees,
        unassociatedRowsCount,
        parseWarnings,
    };
}
