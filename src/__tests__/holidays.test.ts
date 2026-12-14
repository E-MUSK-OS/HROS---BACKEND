import { Role } from '@prisma/client';
import { calculateMonthlySalaryWithHolidays } from '../services/salaryCalculation.service';
import { requireAdmin } from '../middlewares/role.middleware';

describe('Holiday Salary Calculation & RBAC', () => {
  const month = 11; // November 2026 has 30 days
  const year = 2026;
  const basicSalary = 30000; // perDaySalary = 30000 / 30 = 1000
  const dailyHours = 8;

  // Helper to generate 30 days of full attendance (8h/day = 480 mins/day)
  function makeFullMonthAttendance(overrides: Record<string, Partial<any>> = {}) {
    const records = [];
    for (let d = 1; d <= 30; d++) {
      const dateStr = `2026-11-${String(d).padStart(2, '0')}`;
      records.push({
        attendanceDate: dateStr,
        totalMinutes: 480,
        overtimeMinutes: 0,
        normalizedStatus: 'PRESENT',
        inTime: '09:00',
        outTime: '17:00',
        ...(overrides[dateStr] || {}),
      });
    }
    return records;
  }

  test('Paid holiday: no salary deduction even if employee did not punch in', () => {
    const attendance = makeFullMonthAttendance({
      '2026-11-10': {
        totalMinutes: 0,
        normalizedStatus: 'ABSENT',
        inTime: null,
        outTime: null,
      },
    });

    const result = calculateMonthlySalaryWithHolidays({
      month,
      year,
      basicSalary,
      dailyHours,
      attendanceRecords: attendance,
      holidays: [{ id: 'h1', holidayDate: '2026-11-10', reason: 'Diwali', isPaid: true }],
      otherDeduction: 0,
      bonus: 0,
    });

    expect(result.perDaySalary).toBe(1000);
    expect(result.paidHolidayDays).toBe(1);
    expect(result.totalDeduction).toBe(0);
    expect(result.netSalary).toBe(30000);
  });

  test('Unpaid holiday: deducts 1 day salary (monthly / daysInMonth) if employee did not punch in', () => {
    const attendance = makeFullMonthAttendance({
      '2026-11-12': {
        totalMinutes: 0,
        normalizedStatus: 'HOLIDAY',
        inTime: null,
        outTime: null,
      },
    });

    const result = calculateMonthlySalaryWithHolidays({
      month,
      year,
      basicSalary,
      dailyHours,
      attendanceRecords: attendance,
      holidays: [{ id: 'h2', holidayDate: '2026-11-12', reason: 'Local Bandh', isPaid: false }],
      otherDeduction: 0,
      bonus: 0,
    });

    expect(result.unpaidHolidayDays).toBe(1);
    expect(result.totalDeduction).toBe(1000);
    expect(result.netSalary).toBe(29000);
  });

  test('Unpaid holiday: if employee actually punched in, count as present with no deduction', () => {
    const attendance = makeFullMonthAttendance({
      '2026-11-12': {
        totalMinutes: 480,
        normalizedStatus: 'PRESENT',
        inTime: '09:05',
        outTime: '17:10',
      },
    });

    const result = calculateMonthlySalaryWithHolidays({
      month,
      year,
      basicSalary,
      dailyHours,
      attendanceRecords: attendance,
      holidays: [{ id: 'h2', holidayDate: '2026-11-12', reason: 'Local Bandh', isPaid: false }],
      otherDeduction: 0,
      bonus: 0,
    });

    expect(result.unpaidHolidayWorkedDays).toBe(1);
    expect(result.unpaidHolidayDays).toBe(0);
    expect(result.totalDeduction).toBe(0);
    expect(result.netSalary).toBe(30000);
  });

  test('Weekly off + Paid holiday: holiday paid setting wins (no deduction)', () => {
    const attendance = makeFullMonthAttendance({
      '2026-11-15': {
        totalMinutes: 0,
        normalizedStatus: 'WEEKLY_OFF',
        inTime: null,
        outTime: null,
      },
    });

    const result = calculateMonthlySalaryWithHolidays({
      month,
      year,
      basicSalary,
      dailyHours,
      attendanceRecords: attendance,
      holidays: [{ id: 'h3', holidayDate: '2026-11-15', reason: 'Festival', isPaid: true }],
      otherDeduction: 0,
      bonus: 0,
    });

    expect(result.paidHolidayDays).toBe(1);
    expect(result.totalDeduction).toBe(0);
    expect(result.netSalary).toBe(30000);
  });

  test('Weekly off + Unpaid holiday: holiday unpaid setting wins (deducts day salary if not punched in)', () => {
    const attendance = makeFullMonthAttendance({
      '2026-11-15': {
        totalMinutes: 480, // even if weekly off had auto-credited minutes
        normalizedStatus: 'WEEKLY_OFF',
        inTime: null,
        outTime: null,
      },
    });

    const result = calculateMonthlySalaryWithHolidays({
      month,
      year,
      basicSalary,
      dailyHours,
      attendanceRecords: attendance,
      holidays: [{ id: 'h4', holidayDate: '2026-11-15', reason: 'Unpaid Off', isPaid: false }],
      otherDeduction: 0,
      bonus: 0,
    });

    expect(result.unpaidHolidayDays).toBe(1);
    expect(result.totalDeduction).toBe(1000);
    expect(result.netSalary).toBe(29000);
  });

  test('requireAdmin blocks Supervisor and User on server with 403', () => {
    const makeRes = () => {
      const res: any = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      return res;
    };

    const next = jest.fn();
    const supRes = makeRes();
    requireAdmin(
      { user: { userId: 'u1', email: 's@test.com', role: Role.USER, fullName: 'Sup', isSupervisor: true } } as any,
      supRes,
      next
    );
    expect(supRes.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();

    const adminNext = jest.fn();
    const adminRes = makeRes();
    requireAdmin(
      { user: { userId: 'a1', email: 'a@test.com', role: Role.ADMIN, fullName: 'Admin' } } as any,
      adminRes,
      adminNext
    );
    expect(adminNext).toHaveBeenCalled();
  });
});
