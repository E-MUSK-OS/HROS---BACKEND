"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LeaveController = void 0;
const prisma_1 = require("../database/prisma");
const audit_service_1 = require("../services/audit.service");
const socket_service_1 = require("../services/socket.service");
const notification_service_1 = require("../services/notification.service");
const client_1 = require("@prisma/client");
const ensureHolidaysSchema_1 = require("../database/ensureHolidaysSchema");
function toUtcIsoDate(d) {
    return d.toISOString().slice(0, 10);
}
function enumerateIsoDates(start, end) {
    const result = [];
    const s = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
    const e = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
    const cursor = new Date(s);
    while (cursor <= e) {
        result.push(toUtcIsoDate(cursor));
        cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return result;
}
function parsePartialCancelled(raw) {
    if (!raw)
        return null;
    const m = raw.match(/^\[PARTIAL_CANCELLED:([^\]]+)\]\s*(.*)$/);
    if (!m)
        return null;
    const dates = m[1].split(',').map((d) => d.trim()).filter(Boolean);
    return { dates, reason: (m[2] || '').trim() };
}
class LeaveController {
    // Create / Apply for leave
    static async createLeave(req, res, next) {
        try {
            const user = req.user;
            const { applicantName, leaveType, startDate, endDate, reason } = req.body;
            if (!startDate) {
                res.status(400).json({ success: false, error: { message: 'Start date is required' } });
                return;
            }
            if (!reason || !reason.trim()) {
                res.status(400).json({ success: false, error: { message: 'Reason for leave is required' } });
                return;
            }
            const cleanedLeaveType = (leaveType && typeof leaveType === 'string' && leaveType.trim())
                ? leaveType.trim()
                : 'Holiday';
            const parsedStart = new Date(startDate);
            const parsedEnd = endDate ? new Date(endDate) : new Date(startDate);
            // Block leave applications on official holidays
            await (0, ensureHolidaysSchema_1.ensureHolidaysSchema)();
            const startIso = toUtcIsoDate(parsedStart);
            const endIso = toUtcIsoDate(parsedEnd);
            const conflictingHolidays = (await prisma_1.prisma.$queryRawUnsafe(`SELECT TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holidayDate", "reason"
         FROM "holidays"
         WHERE "holiday_date" >= $1::date AND "holiday_date" <= $2::date
         ORDER BY "holiday_date" ASC`, startIso <= endIso ? startIso : endIso, startIso <= endIso ? endIso : startIso));
            if (conflictingHolidays.length > 0) {
                const first = conflictingHolidays[0];
                res.status(400).json({
                    success: false,
                    error: {
                        message: `${first.holidayDate} is an official holiday (${first.reason}). You cannot apply for leave on an official holiday.`,
                    },
                });
                return;
            }
            const leave = await prisma_1.prisma.leaveRequest.create({
                data: {
                    userId: user.userId,
                    applicantName: user.fullName,
                    leaveType: cleanedLeaveType,
                    startDate: parsedStart,
                    endDate: parsedEnd,
                    reason: reason.trim(),
                    status: client_1.LeaveStatus.PENDING,
                },
                include: {
                    user: {
                        select: {
                            id: true,
                            fullName: true,
                            email: true,
                            avatarUrl: true,
                            department: true,
                            role: true,
                        },
                    },
                },
            });
            // Find company admins to notify (Master Admin is excluded from leave & holiday notifications)
            const admins = await prisma_1.prisma.user.findMany({
                where: {
                    isSuperAdmin: false,
                    status: 'ACTIVE',
                    OR: [
                        { id: user.adminId || undefined },
                        { role: client_1.Role.ADMIN },
                    ],
                },
                select: { id: true },
            });
            const formattedStart = parsedStart.toLocaleDateString();
            const formattedEnd = parsedEnd.toLocaleDateString();
            const dateLabel = formattedStart === formattedEnd ? formattedStart : `${formattedStart} - ${formattedEnd}`;
            // Notify admins
            for (const admin of admins) {
                if (admin.id !== user.userId) {
                    await notification_service_1.NotificationService.create({
                        userId: admin.id,
                        actorId: user.userId,
                        title: `🏖️ Leave Request: ${leave.applicantName}`,
                        message: `${leave.applicantName} requested leave for ${dateLabel}. Reason: "${reason.trim()}"`,
                        type: client_1.NotificationType.LEAVE_REQUEST,
                        link: '/leaves',
                        priority: 'HIGH',
                        metadata: { leaveId: leave.id, applicantId: user.userId },
                    }).catch(() => { });
                }
            }
            // Real-time broadcast
            socket_service_1.SocketService.broadcastToAll('leave_status_updated', {
                leaveId: leave.id,
                status: client_1.LeaveStatus.PENDING,
            });
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: 'LEAVE_REQUEST_CREATED',
                entityType: 'LEAVE_REQUEST',
                entityId: leave.id,
                metadata: { leaveType: cleanedLeaveType, startDate, endDate, reason },
            }).catch(() => { });
            res.status(201).json({
                success: true,
                data: { leave },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // List leaves
    static async listLeaves(req, res, next) {
        try {
            const user = req.user;
            const status = req.query.status;
            const myOnly = req.query.myOnly === 'true';
            const andConditions = [];
            // Access control
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN && !myOnly) {
                    andConditions.push({
                        OR: [
                            { user: { adminId: user.userId } },
                            { userId: user.userId },
                        ],
                    });
                }
                else {
                    andConditions.push({ userId: user.userId });
                }
            }
            else if (myOnly) {
                andConditions.push({ userId: user.userId });
            }
            if (status && status !== 'ALL' && Object.values(client_1.LeaveStatus).includes(status)) {
                andConditions.push({ status: status });
            }
            const where = andConditions.length > 0 ? { AND: andConditions } : {};
            const leaves = await prisma_1.prisma.leaveRequest.findMany({
                where,
                include: {
                    user: {
                        select: {
                            id: true,
                            fullName: true,
                            email: true,
                            avatarUrl: true,
                            department: true,
                            role: true,
                        },
                    },
                },
                orderBy: { createdAt: 'desc' },
            });
            res.json({
                success: true,
                data: { leaves },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Approve leave
    static async approveLeave(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            if (user.role !== client_1.Role.ADMIN && !user.isSuperAdmin) {
                res.status(403).json({ success: false, error: { message: 'Only administrators can approve leave requests.' } });
                return;
            }
            const leave = await prisma_1.prisma.leaveRequest.findUnique({
                where: { id },
                include: { user: true },
            });
            if (!leave) {
                res.status(404).json({ success: false, error: { message: 'Leave request not found.' } });
                return;
            }
            if (leave.status !== client_1.LeaveStatus.PENDING) {
                res.status(400).json({ success: false, error: { message: `Leave request has already been ${leave.status.toLowerCase()}.` } });
                return;
            }
            const updated = await prisma_1.prisma.leaveRequest.update({
                where: { id },
                data: {
                    status: client_1.LeaveStatus.APPROVED,
                    reviewedBy: user.fullName,
                    reviewedAt: new Date(),
                },
                include: {
                    user: {
                        select: {
                            id: true,
                            fullName: true,
                            email: true,
                            avatarUrl: true,
                            department: true,
                            role: true,
                        },
                    },
                },
            });
            const formattedDate = new Date(updated.startDate).toLocaleDateString();
            // Notify the applicant
            await notification_service_1.NotificationService.create({
                userId: updated.userId,
                actorId: user.userId,
                title: `✅ Leave Request Approved`,
                message: `Your leave request for ${formattedDate} has been approved by ${user.fullName}.`,
                type: client_1.NotificationType.LEAVE_APPROVED,
                link: '/leaves',
                priority: 'HIGH',
                metadata: { leaveId: id, status: client_1.LeaveStatus.APPROVED },
            }).catch(() => { });
            socket_service_1.SocketService.notifyUser(updated.userId, 'leave_status_updated', {
                leaveId: id,
                status: client_1.LeaveStatus.APPROVED,
            });
            socket_service_1.SocketService.broadcastToAll('leave_status_updated', {
                leaveId: id,
                status: client_1.LeaveStatus.APPROVED,
            });
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: 'LEAVE_REQUEST_APPROVED',
                entityType: 'LEAVE_REQUEST',
                entityId: id,
                metadata: { applicantId: updated.userId },
            }).catch(() => { });
            res.json({
                success: true,
                data: { leave: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Reject leave (Compulsory rejection reason required)
    static async rejectLeave(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const { rejectionReason } = req.body;
            if (user.role !== client_1.Role.ADMIN && !user.isSuperAdmin) {
                res.status(403).json({ success: false, error: { message: 'Only administrators can reject leave requests.' } });
                return;
            }
            if (!rejectionReason || !rejectionReason.trim()) {
                res.status(400).json({
                    success: false,
                    error: { message: 'A reason for rejecting the leave is compulsory.' },
                });
                return;
            }
            const leave = await prisma_1.prisma.leaveRequest.findUnique({
                where: { id },
                include: { user: true },
            });
            if (!leave) {
                res.status(404).json({ success: false, error: { message: 'Leave request not found.' } });
                return;
            }
            if (leave.status !== client_1.LeaveStatus.PENDING) {
                res.status(400).json({ success: false, error: { message: `Leave request has already been ${leave.status.toLowerCase()}.` } });
                return;
            }
            const updated = await prisma_1.prisma.leaveRequest.update({
                where: { id },
                data: {
                    status: client_1.LeaveStatus.REJECTED,
                    rejectionReason: rejectionReason.trim(),
                    reviewedBy: user.fullName,
                    reviewedAt: new Date(),
                },
                include: {
                    user: {
                        select: {
                            id: true,
                            fullName: true,
                            email: true,
                            avatarUrl: true,
                            department: true,
                            role: true,
                        },
                    },
                },
            });
            const formattedDate = new Date(updated.startDate).toLocaleDateString();
            // Notify applicant with compulsory reason
            await notification_service_1.NotificationService.create({
                userId: updated.userId,
                actorId: user.userId,
                title: `❌ Leave Request Rejected`,
                message: `Your leave request for ${formattedDate} was rejected by ${user.fullName}. Reason: "${rejectionReason.trim()}"`,
                type: client_1.NotificationType.LEAVE_REJECTED,
                link: '/leaves',
                priority: 'HIGH',
                metadata: {
                    leaveId: id,
                    status: client_1.LeaveStatus.REJECTED,
                    rejectionReason: rejectionReason.trim(),
                },
            }).catch(() => { });
            socket_service_1.SocketService.notifyUser(updated.userId, 'leave_status_updated', {
                leaveId: id,
                status: client_1.LeaveStatus.REJECTED,
                rejectionReason: rejectionReason.trim(),
            });
            socket_service_1.SocketService.broadcastToAll('leave_status_updated', {
                leaveId: id,
                status: client_1.LeaveStatus.REJECTED,
            });
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: 'LEAVE_REQUEST_REJECTED',
                entityType: 'LEAVE_REQUEST',
                entityId: id,
                metadata: { applicantId: updated.userId, rejectionReason: rejectionReason.trim() },
            }).catch(() => { });
            res.json({
                success: true,
                data: { leave: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Delete / cancel leave
    static async deleteLeave(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const leave = await prisma_1.prisma.leaveRequest.findUnique({
                where: { id },
            });
            if (!leave) {
                res.status(404).json({ success: false, error: { message: 'Leave request not found.' } });
                return;
            }
            if (leave.userId !== user.userId && user.role !== client_1.Role.ADMIN && !user.isSuperAdmin) {
                res.status(403).json({ success: false, error: { message: 'Unauthorized to delete this leave request.' } });
                return;
            }
            const updated = await prisma_1.prisma.leaveRequest.update({
                where: { id },
                data: {
                    status: client_1.LeaveStatus.REJECTED,
                    rejectionReason: '[CANCELLED] Cancelled by applicant',
                    reviewedBy: user.fullName,
                    reviewedAt: new Date(),
                },
                include: {
                    user: {
                        select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, role: true },
                    },
                },
            });
            socket_service_1.SocketService.broadcastToAll('leave_status_updated', {
                leaveId: id,
                leave: updated,
            });
            res.json({ success: true, data: { leave: updated }, message: 'Leave request cancelled.' });
        }
        catch (error) {
            next(error);
        }
    }
    // Request cancellation of an approved leave (User sends to Admin, supports partial dates)
    static async requestCancellation(req, res, next) {
        try {
            const id = req.params.id;
            const { cancelReason, cancelDates } = req.body;
            const user = req.user;
            if (!cancelReason || cancelReason.trim().length < 3) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Please provide a brief reason for cancelling this leave.' },
                });
                return;
            }
            const leave = await prisma_1.prisma.leaveRequest.findUnique({ where: { id } });
            if (!leave) {
                res.status(404).json({ success: false, error: { message: 'Leave request not found.' } });
                return;
            }
            if (leave.userId !== user.userId) {
                res.status(403).json({ success: false, error: { message: 'You can only request cancellation for your own leave.' } });
                return;
            }
            if (leave.status !== client_1.LeaveStatus.APPROVED) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Cancellation requests are only for approved leaves.' },
                });
                return;
            }
            const todayStart = new Date();
            todayStart.setHours(0, 0, 0, 0);
            const leaveEnd = new Date(leave.endDate);
            leaveEnd.setHours(23, 59, 59, 999);
            if (leaveEnd.getTime() < todayStart.getTime()) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Cannot cancel a leave whose date has already passed.' },
                });
                return;
            }
            const allLeaveDates = enumerateIsoDates(new Date(leave.startDate), new Date(leave.endDate));
            const prevPartial = parsePartialCancelled(leave.rejectionReason);
            const prevCancelledSet = new Set(prevPartial?.dates || []);
            const activeLeaveDates = allLeaveDates.filter((d) => !prevCancelledSet.has(d));
            let normalizedCancelDates = [];
            if (Array.isArray(cancelDates) && cancelDates.length > 0) {
                const activeSet = new Set(activeLeaveDates);
                normalizedCancelDates = Array.from(new Set(cancelDates.map((d) => String(d).trim()).filter((d) => activeSet.has(d)))).sort();
                if (normalizedCancelDates.length === 0) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Selected cancellation dates must be within the active approved leave dates.' },
                    });
                    return;
                }
            }
            const isPartial = normalizedCancelDates.length > 0 && normalizedCancelDates.length < activeLeaveDates.length;
            const prevPrefix = prevPartial && prevPartial.dates.length > 0
                ? `|PREV_CANCELLED:${prevPartial.dates.join(',')}`
                : '';
            const storedMarker = isPartial
                ? `[CANCEL_REQUEST_DATES:${normalizedCancelDates.join(',')}${prevPrefix}] ${cancelReason.trim()}`
                : `[CANCEL_REQUEST${prevPrefix}] ${cancelReason.trim()}`;
            const updated = await prisma_1.prisma.leaveRequest.update({
                where: { id },
                data: {
                    rejectionReason: storedMarker,
                },
                include: {
                    user: {
                        select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, role: true },
                    },
                },
            });
            const admins = await prisma_1.prisma.user.findMany({
                where: {
                    isSuperAdmin: false,
                    status: 'ACTIVE',
                    OR: [
                        { id: user.adminId || undefined },
                        { role: client_1.Role.ADMIN },
                    ],
                },
                select: { id: true },
            });
            const dateSuffix = isPartial ? ` (${normalizedCancelDates.join(', ')})` : '';
            await Promise.all(admins.map((admin) => notification_service_1.NotificationService.create({
                userId: admin.id,
                actorId: user.userId,
                title: `Leave Cancellation Request: ${user.fullName}`,
                message: `${user.fullName} wants to cancel their ${leave.leaveType} leave${dateSuffix}: "${cancelReason.trim()}"`,
                type: client_1.NotificationType.LEAVE_REQUEST,
                link: '/leaves',
            }).catch(() => { })));
            socket_service_1.SocketService.broadcastToAll('leave_status_updated', {
                leaveId: id,
                leave: updated,
            });
            res.json({ success: true, data: { leave: updated } });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin approves cancellation -> supports full or partial-date cancellation
    static async approveCancellation(req, res, next) {
        try {
            const id = req.params.id;
            const admin = req.user;
            const leave = await prisma_1.prisma.leaveRequest.findUnique({ where: { id } });
            if (!leave) {
                res.status(404).json({ success: false, error: { message: 'Leave request not found.' } });
                return;
            }
            const rawMarker = leave.rejectionReason || '';
            const partialMatch = rawMarker.match(/^\[CANCEL_REQUEST_DATES:([^\]]+)\]\s*(.*)$/);
            const fullMatch = rawMarker.match(/^\[CANCEL_REQUEST(?:\|PREV_CANCELLED:([^\]]+))?\]\s*(.*)$/);
            if (!partialMatch && !fullMatch) {
                res.status(400).json({
                    success: false,
                    error: { message: 'No pending cancellation request found for this leave.' },
                });
                return;
            }
            let updated;
            let newlyCancelledDates = [];
            if (partialMatch) {
                const [datesPart, prevPart] = partialMatch[1].split('|PREV_CANCELLED:');
                newlyCancelledDates = datesPart
                    .split(',')
                    .map((d) => d.trim())
                    .filter(Boolean)
                    .sort();
                const prevDates = prevPart
                    ? prevPart.split(',').map((d) => d.trim()).filter(Boolean)
                    : [];
                const allCancelledSet = new Set([...prevDates, ...newlyCancelledDates]);
                const allCancelledDates = Array.from(allCancelledSet).sort();
                const cancelReasonText = (partialMatch[2] || '').trim();
                const allLeaveDates = enumerateIsoDates(new Date(leave.startDate), new Date(leave.endDate));
                const remainingDates = allLeaveDates.filter((d) => !allCancelledSet.has(d));
                if (remainingDates.length === 0) {
                    updated = await prisma_1.prisma.leaveRequest.update({
                        where: { id },
                        data: {
                            status: client_1.LeaveStatus.REJECTED,
                            rejectionReason: cancelReasonText ? `[CANCELLED] ${cancelReasonText}` : '[CANCELLED] Cancellation approved',
                            reviewedBy: admin.fullName,
                            reviewedAt: new Date(),
                        },
                        include: {
                            user: {
                                select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, role: true },
                            },
                        },
                    });
                }
                else {
                    // Keep ONE single LeaveRequest row and record the cancelled dates on it
                    updated = await prisma_1.prisma.leaveRequest.update({
                        where: { id },
                        data: {
                            status: client_1.LeaveStatus.APPROVED,
                            rejectionReason: `[PARTIAL_CANCELLED:${allCancelledDates.join(',')}] ${cancelReasonText}`,
                            reviewedBy: admin.fullName,
                            reviewedAt: new Date(),
                        },
                        include: {
                            user: {
                                select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, role: true },
                            },
                        },
                    });
                }
            }
            else {
                const cancelReasonText = (fullMatch?.[2] || '').trim();
                updated = await prisma_1.prisma.leaveRequest.update({
                    where: { id },
                    data: {
                        status: client_1.LeaveStatus.REJECTED,
                        rejectionReason: cancelReasonText ? `[CANCELLED] ${cancelReasonText}` : '[CANCELLED] Cancellation approved',
                        reviewedBy: admin.fullName,
                        reviewedAt: new Date(),
                    },
                    include: {
                        user: {
                            select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, role: true },
                        },
                    },
                });
            }
            const notifMsg = newlyCancelledDates.length > 0
                ? `Your cancellation request for ${newlyCancelledDates.join(', ')} was approved by ${admin.fullName}. Remaining leave dates stay approved.`
                : `Your leave cancellation request was approved by ${admin.fullName}. Your leave has been marked as cancelled.`;
            await notification_service_1.NotificationService.create({
                userId: leave.userId,
                actorId: admin.userId,
                title: 'Leave Cancellation Approved',
                message: notifMsg,
                type: client_1.NotificationType.LEAVE_APPROVED,
                link: '/leaves',
            }).catch(() => { });
            socket_service_1.SocketService.broadcastToAll('leave_status_updated', {
                leaveId: id,
                leave: updated,
            });
            res.json({ success: true, data: { leave: updated }, message: 'Leave cancellation approved.' });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin declines cancellation -> keeps the leave as APPROVED
    static async declineCancellation(req, res, next) {
        try {
            const id = req.params.id;
            const admin = req.user;
            const leave = await prisma_1.prisma.leaveRequest.findUnique({ where: { id } });
            if (!leave) {
                res.status(404).json({ success: false, error: { message: 'Leave request not found.' } });
                return;
            }
            const prevMatch = (leave.rejectionReason || '').match(/\|PREV_CANCELLED:([^\]]+)/);
            const restoredReason = prevMatch ? `[PARTIAL_CANCELLED:${prevMatch[1]}] ` : null;
            const updated = await prisma_1.prisma.leaveRequest.update({
                where: { id },
                data: { rejectionReason: restoredReason },
                include: {
                    user: {
                        select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, role: true },
                    },
                },
            });
            await notification_service_1.NotificationService.create({
                userId: leave.userId,
                actorId: admin.userId,
                title: 'Leave Cancellation Declined',
                message: `Your leave cancellation request was declined by ${admin.fullName}. Your leave remains approved.`,
                type: client_1.NotificationType.LEAVE_REJECTED,
                link: '/leaves',
            }).catch(() => { });
            socket_service_1.SocketService.broadcastToAll('leave_status_updated', {
                leaveId: id,
                leave: updated,
            });
            res.json({ success: true, data: { leave: updated } });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.LeaveController = LeaveController;
