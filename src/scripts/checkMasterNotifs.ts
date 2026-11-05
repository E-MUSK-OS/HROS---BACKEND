import { prisma } from '../database/prisma';

async function main() {
  const superAdmins = await prisma.user.findMany({
    where: { OR: [{ isSuperAdmin: true }, { email: 'netutechno@gmail.com' }] },
    select: { id: true, email: true, fullName: true },
  });

  console.log('Super Admins found:', superAdmins);

  for (const sa of superAdmins) {
    const notifs = await prisma.notification.findMany({
      where: { userId: sa.id },
      orderBy: { createdAt: 'desc' },
    });
    console.log(`\nNotifications for ${sa.fullName} (${sa.email}) - Total: ${notifs.length}:`);
    for (const n of notifs) {
      console.log(`- [${n.type}] "${n.title}" | isRead: ${n.isRead} | id: ${n.id}`);
    }
  }

  await prisma.$disconnect();
}

main();

