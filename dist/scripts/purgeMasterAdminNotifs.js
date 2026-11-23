"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const prisma_1 = require("../database/prisma");
const client_1 = require("@prisma/client");
async function main() {
    console.log('--- Purging non-USER_REGISTRATION notifications for Master Admins ---');
    const superAdmins = await prisma_1.prisma.user.findMany({
        where: { OR: [{ isSuperAdmin: true }, { email: 'netutechno@gmail.com' }] },
        select: { id: true, email: true, fullName: true },
    });
    for (const sa of superAdmins) {
        const deleted = await prisma_1.prisma.notification.deleteMany({
            where: {
                userId: sa.id,
                type: { not: client_1.NotificationType.USER_REGISTRATION },
            },
        });
        console.log(`Master Admin: ${sa.fullName} (${sa.email}) - Removed ${deleted.count} non-request notifications.`);
        const remaining = await prisma_1.prisma.notification.findMany({
            where: { userId: sa.id },
            select: { id: true, type: true, title: true, isRead: true },
        });
        console.log(`Remaining notifications (${remaining.length}):`);
        remaining.forEach((r) => console.log(` - [${r.type}] ${r.title} (isRead: ${r.isRead})`));
    }
    await prisma_1.prisma.$disconnect();
}
main().catch(async (e) => {
    console.error(e);
    await prisma_1.prisma.$disconnect();
});
