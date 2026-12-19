import webpush from 'web-push';
import { config } from '../config';
import { prisma } from '../database/prisma';
import { SocketService } from './socket.service';
import { NotificationType } from '@prisma/client';

// Configure Web Push VAPID credentials
if (config.vapidPublicKey && config.vapidPrivateKey) {
  try {
    webpush.setVapidDetails(
      config.vapidSubject,
      config.vapidPublicKey,
      config.vapidPrivateKey
    );
    console.log('[WebPush] VAPID credentials successfully configured');
  } catch (err: any) {
    console.warn('[WebPush] Failed to set VAPID details:', err.message);
  }
}

export interface CreateNotificationParams {
  userId: string;
  actorId?: string;
  title: string;
  message: string;
  type: NotificationType;
  link?: string;
  priority?: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
  metadata?: any;
  skipPush?: boolean;
}

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  icon?: string;
  badge?: string;
  tag?: string;
  priority?: string;
  data?: any;
}

export interface PushSubscriptionResult {
  endpoint: string;
  statusCode?: number;
  ok: boolean;
  error?: string;
}

export interface PushDeliveryResult {
  subscriptions: number;
  sent: number;
  failed: number;
  results: PushSubscriptionResult[];
}

export class NotificationService {
  /**
   * Helper to check if user preferences permit this notification type
   */
  private static shouldNotify(type: NotificationType, preferences: any): boolean {
    if (!preferences || typeof preferences !== 'object') return true;

    // Direct mapping to user preference switches
    switch (type) {
      case NotificationType.TASK_ASSIGNED:
      case NotificationType.TASK_REASSIGNED:
      case NotificationType.TASK_STATUS_CHANGED:
      case NotificationType.DEADLINE_UPCOMING:
      case NotificationType.TASK_OVERDUE:
        return preferences.taskUpdates !== false;

      case NotificationType.REPORT_SUBMITTED:
      case NotificationType.REPORT_APPROVED:
      case NotificationType.REPORT_REJECTED:
      case NotificationType.REPORT_CHANGES_REQUESTED:
        return preferences.reportUpdates !== false;

      case NotificationType.ANNOUNCEMENT:
        return preferences.announcements !== false;

      case NotificationType.CHAT_MESSAGE:
        return preferences.chatMessages !== false;

      case NotificationType.SYSTEM_ALERT:
      case NotificationType.SECURITY_ALERT:
      case NotificationType.USER_REGISTRATION:
      case NotificationType.USER_APPROVED:
        return preferences.systemAlerts !== false;

      case NotificationType.CALENDAR_REMINDER:
      case NotificationType.LEAVE_REQUEST:
      case NotificationType.LEAVE_APPROVED:
      case NotificationType.LEAVE_REJECTED:
        return true;

      default:
        return true;
    }
  }

  /**
   * Send Web Push notification to all active devices registered for a user
   */
  static async sendPushToUser(userId: string, payload: PushPayload): Promise<PushDeliveryResult> {
    try {
      const subscriptions = await prisma.pushSubscription.findMany({
        where: { userId },
      });

      if (!subscriptions.length) return { subscriptions: 0, sent: 0, failed: 0, results: [] };

      let sent = 0;
      let failed = 0;
      const results: PushSubscriptionResult[] = [];
      const targetUrl = payload.url || '/notifications';

      const pushData = JSON.stringify({
        title: payload.title,
        body: payload.body,
        url: targetUrl,
        icon: payload.icon || '/icon-192.png',
        badge: payload.badge || '/icon.png',
        tag: payload.tag || 'hros-notification',
        timestamp: Date.now(),
        data: {
          url: targetUrl,
          ...payload.data,
        },
      });

      const sendPromises = subscriptions.map(async (sub) => {
        const shortEndpoint = `${sub.endpoint.slice(0, 48)}...`;
        try {
          const response = await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: {
                p256dh: sub.p256dh,
                auth: sub.auth,
              },
            },
            pushData,
            {
              urgency: 'high',
              TTL: 86400, // 24 hours
              timeout: 5000,
            }
          );
          sent += 1;
          console.log(`[WebPush] Delivered to user ${userId} (${shortEndpoint}) -> status ${response.statusCode}`);
          results.push({ endpoint: shortEndpoint, statusCode: response.statusCode, ok: true });
        } catch (error: any) {
          failed += 1;
          const statusCode = error?.statusCode;
          const errorBody = error?.body ? String(error.body).slice(0, 300) : '';
          console.warn(
            `[WebPush Error] User ${userId} (${shortEndpoint}) -> status=${statusCode ?? 'unknown'} msg=${error?.message} body=${errorBody}`
          );
          if (statusCode === 404 || statusCode === 410) {
            console.log(`[WebPush] Pruning expired (${statusCode}) subscription for user ${userId} (${shortEndpoint})`);
            await prisma.pushSubscription.delete({
              where: { id: sub.id },
            }).catch(() => {});
          } else if (statusCode === 401 || statusCode === 403) {
            console.error(
              `[WebPush VAPID Mismatch] (${statusCode}) Verify VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT on backend match NEXT_PUBLIC_VAPID_PUBLIC_KEY on frontend.`
            );
          } else if (statusCode === 400) {
            console.error(`[WebPush Bad Request] (400) Invalid subscription or payload for ${shortEndpoint}: ${errorBody}`);
          }
          results.push({
            endpoint: shortEndpoint,
            statusCode,
            ok: false,
            error: errorBody || error?.message || 'Push delivery failed',
          });
        }
      });

      await Promise.allSettled(sendPromises);
      return { subscriptions: subscriptions.length, sent, failed, results };
    } catch (err: any) {
      console.warn(`[WebPush] Error dispatching push for user ${userId}:`, err.message);
      return { subscriptions: 0, sent: 0, failed: 1, results: [] };
    }
  }

  /**
   * Centralized method to persist a notification, emit real-time WebSocket, and send Web Push
   */
  static async create(params: CreateNotificationParams) {
    try {
      // Suppress notifications directed to the actor themselves (except ANNOUNCEMENT which should be delivered across all accounts)
      if (params.actorId && params.actorId === params.userId && params.type !== NotificationType.ANNOUNCEMENT) {
        return null;
      }

      // Fetch user preferences
      const user = await prisma.user.findUnique({
        where: { id: params.userId },
        select: {
          id: true,
          email: true,
          fullName: true,
          isSuperAdmin: true,
          notificationPreferences: true,
        },
      });

      if (!user) {
        console.warn(`[NotificationService] Target user ${params.userId} not found.`);
        return null;
      }

      // Master Admin guard: SuperAdmin should ONLY receive new registration request notifications
      const isUserSuperAdmin = Boolean(user.isSuperAdmin || user.email === 'netutechno@gmail.com');
      if (isUserSuperAdmin && params.type !== NotificationType.USER_REGISTRATION) {
        return null;
      }

      const prefs = user.notificationPreferences as any;
      const isAllowed = this.shouldNotify(params.type, prefs);

      // Even if muted, URGENT notifications are always delivered
      if (!isAllowed && params.priority !== 'URGENT') {
        return null;
      }

      // 1. Persist notification in database
      const notification = await prisma.notification.create({
        data: {
          userId: params.userId,
          title: params.title,
          message: params.message,
          type: params.type,
          link: params.link || null,
          priority: params.priority || 'NORMAL',
          metadata: params.metadata || undefined,
        },
      });

      // 2. Fetch updated unread count
      const unreadCount = await prisma.notification.count({
        where: {
          userId: params.userId,
          isRead: false,
          ...(isUserSuperAdmin ? { type: NotificationType.USER_REGISTRATION } : {}),
        },
      });

      // 3. Emit real-time WebSocket events to user's private channel
      SocketService.notifyUser(params.userId, 'notification', {
        ...notification,
        unreadCount,
      });
      SocketService.notifyUser(params.userId, 'unread_count', { unreadCount });

      // 4. Send Web Push to subscribed devices. The service worker suppresses the alert
      // when that browser already has a visible HROS window, avoiding duplicate alerts
      // without relying on Socket.IO connection state (which can be stale).
      const pushEnabled = prefs?.pushNotifications !== false;
      if (pushEnabled && !params.skipPush) {
        this.sendPushToUser(params.userId, {
          title: params.title,
          body: params.message,
          url: params.link || '/notifications',
          priority: params.priority,
          tag: params.type === NotificationType.CHAT_MESSAGE && params.metadata?.conversationId
            ? (params.metadata?.messageId
                ? `chat-${params.metadata.conversationId}-${params.metadata.messageId}`
                : `chat-${params.metadata.conversationId}`)
            : `notif-${notification.id}`,
          data: {
            notificationId: notification.id,
            type: params.type,
            conversationId: params.metadata?.conversationId,
            messageId: params.metadata?.messageId,
            senderName: params.metadata?.senderName,
            senderAvatarUrl: params.metadata?.senderAvatarUrl,
            apiBaseUrl: `${config.backendUrl.replace(/\/+$/, '')}/api/v1`,
            url: params.link || (params.metadata?.conversationId ? `/chat?c=${params.metadata.conversationId}` : '/notifications'),
            ...params.metadata,
          },
        }).catch((err) => {
          console.warn('[NotificationService Push Error]:', err.message);
        });
      }

      return notification;
    } catch (error: any) {
      console.error('[NotificationService Error]: Failed to create notification:', error);
      return null;
    }
  }

  /**
   * Dispatch notification to multiple users simultaneously
   */
  static async notifyMany(userIds: string[], params: Omit<CreateNotificationParams, 'userId'>) {
    const uniqueUserIds = Array.from(new Set(userIds)).filter(Boolean);
    const results = await Promise.allSettled(
      uniqueUserIds.map((userId) => this.create({ ...params, userId }))
    );
    return results;
  }

  /**
   * Dispatch notification to Super Admins & Company Admins
   */
  static async notifyAdmins(params: Omit<CreateNotificationParams, 'userId'>, companyAdminId?: string) {
    const adminQuery: any = {
      OR: [{ role: 'ADMIN', isSuperAdmin: false }],
    };

    // Master Admin only receives USER_REGISTRATION requests
    if (params.type === NotificationType.USER_REGISTRATION) {
      adminQuery.OR.push({ isSuperAdmin: true });
    }

    if (companyAdminId) {
      adminQuery.OR.push({ id: companyAdminId });
    }

    const admins = await prisma.user.findMany({
      where: adminQuery,
      select: { id: true },
    });

    const adminIds = admins.map((a) => a.id);
    return this.notifyMany(adminIds, params);
  }
}

