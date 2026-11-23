"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.UserCodeService = void 0;
const prisma_1 = require("../database/prisma");
class UserCodeService {
    static DEFAULT_PREFIX = 'USER';
    /**
     * Sanitizes a string into a clean uppercase alphanumeric prefix (no spaces, special chars).
     */
    static cleanPrefix(raw) {
        const cleaned = raw
            .trim()
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '');
        return cleaned || this.DEFAULT_PREFIX;
    }
    /**
     * Formats a sequence number into a 3-digit zero-padded string (e.g. 1 -> 001, 2 -> 002).
     */
    static formatCode(prefix, sequenceNumber) {
        return `${prefix}-${String(sequenceNumber).padStart(3, '0')}`;
    }
    /**
     * Resolves the configured prefix for a Sub Admin.
     * Priority: customPrefix -> admin.userCodePrefix -> admin.fullName -> DEFAULT_PREFIX
     */
    static async resolveAdminPrefix(adminId, customPrefix) {
        if (customPrefix && customPrefix.trim()) {
            return this.cleanPrefix(customPrefix);
        }
        if (!adminId)
            return this.DEFAULT_PREFIX;
        const admin = await prisma_1.prisma.user.findUnique({
            where: { id: adminId },
            select: { fullName: true, userCodePrefix: true, isSuperAdmin: true },
        });
        if (!admin)
            return this.DEFAULT_PREFIX;
        if (admin.userCodePrefix && admin.userCodePrefix.trim()) {
            return this.cleanPrefix(admin.userCodePrefix);
        }
        // Default to the first word/token of admin's full name
        const firstName = admin.fullName.trim().split(/\s+/)[0] || admin.fullName;
        return this.cleanPrefix(firstName);
    }
    /**
     * Automatically generates the next unique sequential User Code for an employee under a Sub Admin's workspace.
     * Format: PREFIX-002, PREFIX-003, ... (PREFIX-001 is reserved exclusively for the Sub Admin).
     * Finds the lowest available slot starting from 002.
     * If a user (e.g. 003) is deleted, the next user invited will cover that empty gap (003).
     * When all gaps are filled, it continues sequentially (e.g. 011).
     */
    static async getNextUserCodeForAdmin(adminId, customPrefix) {
        const prefix = await this.resolveAdminPrefix(adminId, customPrefix);
        const prefixWithHyphen = `${prefix}-`;
        const regex = new RegExp(`^${prefix}-(\\d+)$`, 'i');
        // Fetch existing codes from active users and active PENDING invitations with this prefix
        const [allUsersWithPrefix, pendingInvsWithPrefix] = await Promise.all([
            prisma_1.prisma.user.findMany({
                where: {
                    userCode: {
                        startsWith: prefixWithHyphen,
                        mode: 'insensitive',
                    },
                },
                select: { userCode: true },
            }),
            prisma_1.prisma.invitation.findMany({
                where: {
                    status: 'PENDING',
                    userCode: {
                        startsWith: prefixWithHyphen,
                        mode: 'insensitive',
                    },
                },
                select: { userCode: true },
            }),
        ]);
        // Track all globally used codes for this prefix
        const allUsedCodes = new Set();
        const takenNumbers = new Set();
        // Always reserve sequence 1 for the Sub Admin (e.g. NETU-001)
        takenNumbers.add(1);
        for (const u of allUsersWithPrefix) {
            if (u.userCode) {
                const codeUpper = u.userCode.trim().toUpperCase();
                allUsedCodes.add(codeUpper);
                const match = codeUpper.match(regex);
                if (match && match[1]) {
                    const num = parseInt(match[1], 10);
                    if (!isNaN(num))
                        takenNumbers.add(num);
                }
            }
        }
        for (const inv of pendingInvsWithPrefix) {
            if (inv.userCode) {
                const codeUpper = inv.userCode.trim().toUpperCase();
                allUsedCodes.add(codeUpper);
                const match = codeUpper.match(regex);
                if (match && match[1]) {
                    const num = parseInt(match[1], 10);
                    if (!isNaN(num))
                        takenNumbers.add(num);
                }
            }
        }
        // Find the lowest available sequence number starting from 2
        let sequence = 2;
        while (true) {
            const candidate = this.formatCode(prefix, sequence);
            if (!takenNumbers.has(sequence) && !allUsedCodes.has(candidate.toUpperCase())) {
                return candidate;
            }
            sequence++;
        }
    }
    /**
     * Fallback for general code generation when admin context is not explicitly passed.
     * Formats numbers into 3 digits (e.g. PREFIX-002, PREFIX-003).
     * Automatically covers empty slots/gaps.
     */
    static async getNextUserCode(prefixInput) {
        const prefix = this.cleanPrefix(prefixInput || this.DEFAULT_PREFIX);
        const prefixWithHyphen = `${prefix}-`;
        const regex = new RegExp(`^${prefix}-(\\d+)$`, 'i');
        const [usersWithCode, pendingInvitations] = await Promise.all([
            prisma_1.prisma.user.findMany({
                where: {
                    userCode: {
                        startsWith: prefixWithHyphen,
                        mode: 'insensitive',
                    },
                },
                select: { userCode: true },
            }),
            prisma_1.prisma.invitation.findMany({
                where: {
                    status: 'PENDING',
                    userCode: {
                        startsWith: prefixWithHyphen,
                        mode: 'insensitive',
                    },
                },
                select: { userCode: true },
            }),
        ]);
        const allCodes = new Set();
        const takenNumbers = new Set();
        takenNumbers.add(1); // 1 is reserved for Admin
        for (const u of usersWithCode) {
            if (u.userCode) {
                const codeUpper = u.userCode.trim().toUpperCase();
                allCodes.add(codeUpper);
                const match = codeUpper.match(regex);
                if (match && match[1]) {
                    const num = parseInt(match[1], 10);
                    if (!isNaN(num))
                        takenNumbers.add(num);
                }
            }
        }
        for (const inv of pendingInvitations) {
            if (inv.userCode) {
                const codeUpper = inv.userCode.trim().toUpperCase();
                allCodes.add(codeUpper);
                const match = codeUpper.match(regex);
                if (match && match[1]) {
                    const num = parseInt(match[1], 10);
                    if (!isNaN(num))
                        takenNumbers.add(num);
                }
            }
        }
        let sequence = 2;
        while (true) {
            const candidate = this.formatCode(prefix, sequence);
            if (!takenNumbers.has(sequence) && !allCodes.has(candidate.toUpperCase())) {
                return candidate;
            }
            sequence++;
        }
    }
    /**
     * Checks if a specific User Code is available.
     */
    static async isCodeAvailable(code, excludeUserId, excludeInvitationId) {
        const trimmed = code.trim().toUpperCase();
        if (!trimmed)
            return false;
        const [userCount, invitationCount] = await Promise.all([
            prisma_1.prisma.user.count({
                where: {
                    userCode: { equals: trimmed, mode: 'insensitive' },
                    ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
                },
            }),
            prisma_1.prisma.invitation.count({
                where: {
                    userCode: { equals: trimmed, mode: 'insensitive' },
                    status: 'PENDING',
                    ...(excludeInvitationId ? { id: { not: excludeInvitationId } } : {}),
                },
            }),
        ]);
        return userCount === 0 && invitationCount === 0;
    }
}
exports.UserCodeService = UserCodeService;
