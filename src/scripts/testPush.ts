/**
 * HROS - Web Push Diagnostic & Test Utility
 * 
 * Inspects registered subscriptions in Neon DB and dispatches a diagnostic Web Push.
 * Usage: npx tsx src/scripts/testPush.ts [email]
 */

import { prisma } from '../database/prisma';
import { NotificationService } from '../services/notification.service';
import webpush from 'web-push';
import { config } from '../config';

async function main() {
  console.log('\n======================================================');
  console.log('   HROS - Web Push Diagnostics & Test Dispatcher');
  console.log('======================================================\n');

  // Verify VAPID config
  if (!config.vapidPublicKey || !config.vapidPrivateKey) {
    console.error('❌ VAPID keys not configured. Run "npm run setup:vapid" first.');
    process.exit(1);
  }

  console.log('🔑 VAPID Public Key:', config.vapidPublicKey);
  console.log('✉️  VAPID Subject:   ', config.vapidSubject);

  try {
    webpush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);
    console.log('✅ VAPID configuration validated successfully.\n');
  } catch (err: any) {
    console.error('❌ VAPID Validation error:', err.message);
    process.exit(1);
  }

  const targetEmail = process.argv[2];

  // List all subscriptions
  const subscriptions = await prisma.pushSubscription.findMany({
    include: {
      user: {
        select: {
          id: true,
          email: true,
          fullName: true,
          role: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  console.log(`📱 Total Push Subscriptions in Database: ${subscriptions.length}`);
  if (subscriptions.length > 0) {
    console.log('------------------------------------------------------');
    subscriptions.forEach((sub, idx) => {
      console.log(
        ` [${idx + 1}] User: ${sub.user.fullName} (${sub.user.email})` +
        `\n     Device:   ${sub.deviceType || 'unknown'} | ${sub.userAgent?.slice(0, 50) || 'N/A'}...` +
        `\n     Endpoint: ${sub.endpoint.slice(0, 45)}...` +
        `\n     Created:  ${sub.createdAt.toISOString()}`
      );
    });
    console.log('------------------------------------------------------\n');
  } else {
    console.log('ℹ️  No browser push subscriptions registered yet in the database.');
    console.log('   Open HROS in Chrome, go to Notification Settings, and enable "Push Notifications".\n');
  }

  // If a specific target email was given, or subscriptions exist
  let targetUser = null;
  if (targetEmail) {
    targetUser = await prisma.user.findFirst({
      where: { email: { equals: targetEmail, mode: 'insensitive' } },
    });
    if (!targetUser) {
      console.error(`❌ User with email "${targetEmail}" not found.`);
      process.exit(1);
    }
  } else if (subscriptions.length > 0) {
    targetUser = subscriptions[0].user;
  }

  if (targetUser) {
    console.log(`🚀 Dispatching diagnostic test push to: ${targetUser.fullName} (${targetUser.email})...`);
    await NotificationService.sendPushToUser(targetUser.id, {
      title: 'HROS Push Verification',
      body: `Live Web Push confirmed at ${new Date().toLocaleTimeString()}! Real-time background delivery is fully operational.`,
      url: '/notifications',
      priority: 'URGENT',
      tag: 'hros-diagnostic-test',
      data: {
        type: 'SYSTEM_ALERT',
        testTimestamp: Date.now(),
      },
    });
    console.log('✅ Test push dispatch executed. Check target device for notification popup.');
  }

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error('Fatal error during test push:', e);
  await prisma.$disconnect();
  process.exit(1);
});

