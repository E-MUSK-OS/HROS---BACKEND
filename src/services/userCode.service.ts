import { prisma } from '../database/prisma';

export class UserCodeService {
  private static readonly DEFAULT_PREFIX = 'USER';

  /**
   * Sanitizes a string into a clean uppercase alphanumeric prefix (no spaces, special chars).
   */
  static cleanPrefix(raw: string): string {
    const cleaned = raw
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    return cleaned || this.DEFAULT_PREFIX;
  }

  /**
   * Formats a sequence number into a 3-digit zero-padded string (e.g. 1 -> 001, 2 -> 002).
   */
  static formatCode(prefix: string, sequenceNumber: number): string {
    return `${prefix}-${String(sequenceNumber).padStart(3, '0')}`;
  }

  /**
   * Resolves the configured prefix for a Sub Admin.
   * Priority: customPrefix -> admin.userCodePrefix -> admin.fullName -> DEFAULT_PREFIX
   */
  static async resolveAdminPrefix(adminId: string, customPrefix?: string): Promise<string> {
    if (customPrefix && customPrefix.trim()) {
      return this.cleanPrefix(customPrefix);
    }

    if (!adminId) return this.DEFAULT_PREFIX;

    const admin = await prisma.user.findUnique({
      where: { id: adminId },
      select: { fullName: true, userCodePrefix: true, isSuperAdmin: true },
    });

    if (!admin) return this.DEFAULT_PREFIX;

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
   * Numbers are 3 digits (-001, -002, -003...).
   * If any user leaves/is deleted, existing user codes remain unaffected and the sequence does not decrement.
   */
  static async getNextUserCodeForAdmin(adminId: string, customPrefix?: string): Promise<string> {
    const prefix = await this.resolveAdminPrefix(adminId, customPrefix);
    const prefixWithHyphen = `${prefix}-`;
    const regex = new RegExp(`^${prefix}-(\\d+)$`, 'i');

    // Fetch existing codes: admin themselves, users belonging to this admin, and invitations sent by this admin
    const [adminUser, adminUsers, adminInvitations, allUsersWithPrefix, allInvsWithPrefix] = await Promise.all([
      prisma.user.findUnique({
        where: { id: adminId },
        select: { userCode: true },
      }),
      prisma.user.findMany({
        where: { adminId },
        select: { userCode: true },
      }),
      prisma.invitation.findMany({
        where: { invitedById: adminId },
        select: { userCode: true },
      }),
      prisma.user.findMany({
        where: {
          userCode: {
            startsWith: prefixWithHyphen,
            mode: 'insensitive',
          },
        },
        select: { userCode: true },
      }),
      prisma.invitation.findMany({
        where: {
          userCode: {
            startsWith: prefixWithHyphen,
            mode: 'insensitive',
          },
        },
        select: { userCode: true },
      }),
    ]);

    // Track all globally used codes for this prefix to prevent any collision
    const allUsedCodes = new Set<string>();
    for (const u of allUsersWithPrefix) {
      if (u.userCode) allUsedCodes.add(u.userCode.toUpperCase());
    }
    for (const inv of allInvsWithPrefix) {
      if (inv.userCode) allUsedCodes.add(inv.userCode.toUpperCase());
    }

    // Determine max sequence strictly under this Sub Admin
    // Admin is always 001, so employees start at least from 002
    let maxSequence = 1;

    if (adminUser?.userCode) {
      const match = adminUser.userCode.match(regex);
      if (match && match[1]) {
        const num = parseInt(match[1], 10);
        if (!isNaN(num) && num > maxSequence) {
          maxSequence = num;
        }
      }
    }

    for (const u of adminUsers) {
      if (u.userCode) {
        const match = u.userCode.match(regex);
        if (match && match[1]) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxSequence) {
            maxSequence = num;
          }
        }
      }
    }

    for (const inv of adminInvitations) {
      if (inv.userCode) {
        const match = inv.userCode.match(regex);
        if (match && match[1]) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxSequence) {
            maxSequence = num;
          }
        }
      }
    }

    let nextNumber = maxSequence + 1;
    let candidate = this.formatCode(prefix, nextNumber);

    // Guarantee absolute global uniqueness
    while (allUsedCodes.has(candidate.toUpperCase())) {
      nextNumber++;
      candidate = this.formatCode(prefix, nextNumber);
    }

    return candidate;
  }

  /**
   * Fallback for general code generation when admin context is not explicitly passed.
   * Formats numbers into 3 digits (e.g. PREFIX-001, PREFIX-002).
   */
  static async getNextUserCode(prefixInput?: string): Promise<string> {
    const prefix = this.cleanPrefix(prefixInput || this.DEFAULT_PREFIX);
    const prefixWithHyphen = `${prefix}-`;
    const regex = new RegExp(`^${prefix}-(\\d+)$`, 'i');

    const [usersWithCode, invitationsWithCode] = await Promise.all([
      prisma.user.findMany({
        where: {
          userCode: {
            startsWith: prefixWithHyphen,
            mode: 'insensitive',
          },
        },
        select: { userCode: true },
      }),
      prisma.invitation.findMany({
        where: {
          userCode: {
            startsWith: prefixWithHyphen,
            mode: 'insensitive',
          },
        },
        select: { userCode: true },
      }),
    ]);

    const allCodes = new Set<string>();
    let maxSequence = 0;

    for (const u of usersWithCode) {
      if (u.userCode) {
        allCodes.add(u.userCode.toUpperCase());
        const match = u.userCode.match(regex);
        if (match && match[1]) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxSequence) {
            maxSequence = num;
          }
        }
      }
    }

    for (const inv of invitationsWithCode) {
      if (inv.userCode) {
        allCodes.add(inv.userCode.toUpperCase());
        const match = inv.userCode.match(regex);
        if (match && match[1]) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxSequence) {
            maxSequence = num;
          }
        }
      }
    }

    let nextNumber = maxSequence + 1;
    let candidate = this.formatCode(prefix, nextNumber);

    while (allCodes.has(candidate.toUpperCase())) {
      nextNumber++;
      candidate = this.formatCode(prefix, nextNumber);
    }

    return candidate;
  }

  /**
   * Checks if a specific User Code is available.
   */
  static async isCodeAvailable(
    code: string,
    excludeUserId?: string,
    excludeInvitationId?: string
  ): Promise<boolean> {
    const trimmed = code.trim().toUpperCase();
    if (!trimmed) return false;

    const [userCount, invitationCount] = await Promise.all([
      prisma.user.count({
        where: {
          userCode: { equals: trimmed, mode: 'insensitive' },
          ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
        },
      }),
      prisma.invitation.count({
        where: {
          userCode: { equals: trimmed, mode: 'insensitive' },
          ...(excludeInvitationId ? { id: { not: excludeInvitationId } } : {}),
        },
      }),
    ]);

    return userCount === 0 && invitationCount === 0;
  }
}
