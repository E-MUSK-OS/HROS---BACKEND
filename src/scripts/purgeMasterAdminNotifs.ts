import { prisma } from '../database/prisma';
import { NotificationType } from '@prisma/client';

async function main() {
  console.log('--- Purging non-USER_REGISTRATION notifications for Master Admins ---');

  const superAdmins = await prisma.user.findMany({
    where: { OR: [{ isSuperAdmin: true }, { email: 'netutechno@gmail.com' }] },
    select: { id: true, email: true, fullName: true },
  });

  for (const sa of superAdmins) {
    const deleted = await prisma.notification.deleteMany({
      where: {
        userId: sa.id,
        type: { not: NotificationType.USER_REGISTRATION },
      },
    });
    console.log(`Master Admin: ${sa.fullName} (${sa.email}) - Removed ${deleted.count} non-request notifications.`);

    const remaining = await prisma.notification.findMany({
      where: { userId: sa.id },
      select: { id: true, type: true, title: true, isRead: true },
    });
    console.log(`Remaining notifications (${remaining.length}):`);
    remaining.forEach((r) => console.log(` - [${r.type}] ${r.title} (isRead: ${r.isRead})`));
  }

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
});

