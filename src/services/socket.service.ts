import { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import { AuthService, TokenPayload } from './auth.service';
import { prisma } from '../database/prisma';
import { NotificationType } from '@prisma/client';
import { config, isAllowedOrigin } from '../config';

interface AuthenticatedSocket extends Socket {
  user?: TokenPayload;
}

export class SocketService {
  private static io: Server | null = null;
  private static onlineUsers = new Map<string, Set<string>>(); // userId -> Set of socketIds

  static init(server: HttpServer): Server {
    this.io = new Server(server, {
      cors: {
        origin: (origin, callback) => {
          if (isAllowedOrigin(origin)) {
            return callback(null, true);
          }
          return callback(new Error(`CORS blocked for origin: ${origin}`));
        },
        credentials: true,
      },
      pingTimeout: 30000,
      pingInterval: 25000,
      transports: ['websocket', 'polling'],
    });

    // Log low-level Engine.IO connection errors (CORS, transport failures, handshake issues)
    this.io.engine.on('connection_error', (err) => {
      console.error(
        `[Socket Engine] Connection error (code: ${err.code}, message: ${err.message}, origin: ${err.req?.headers?.origin || 'unknown'})`
      );
    });

    // Authentication middleware
    this.io.use((socket: AuthenticatedSocket, next) => {
      let token =
        socket.handshake.auth?.token ||
        (socket.handshake.headers?.authorization?.replace('Bearer ', ''));

      // If token not in auth or Authorization header, extract from cookies
      if (!token && socket.handshake.headers?.cookie) {
        const rawCookies = socket.handshake.headers.cookie;
        const cookiePairs = rawCookies.split(';');
        for (const pair of cookiePairs) {
          const [name, val] = pair.trim().split('=');
          if (name === 'token' && val) {
            token = decodeURIComponent(val);
            break;
          }
        }
      }

      if (!token) {
        console.warn(`[Socket] Auth rejected (missing token) for socket ${socket.id}`);
        return next(new Error('Authentication required for WebSocket connection'));
      }

      const decoded = AuthService.verifyToken(token);
      if (!decoded) {
        console.warn(`[Socket] Auth rejected (invalid/expired token) for socket ${socket.id}`);
        return next(new Error('Invalid or expired token'));
      }

      socket.user = decoded;
      next();
    });

    this.io.on('connection', (socket: AuthenticatedSocket) => {
      const user = socket.user;
      if (!user) {
        socket.disconnect();
        return;
      }

      // Track online user presence
      const userSockets = this.onlineUsers.get(user.userId) || new Set<string>();
      const wasOffline = userSockets.size === 0;
      userSockets.add(socket.id);
      this.onlineUsers.set(user.userId, userSockets);

      // Join user to personal room for direct notifications
      socket.join(`user:${user.userId}`);
      console.log(
        `[Socket] User connected: ${user.fullName} (userId: ${user.userId}, socketId: ${socket.id}, transport: ${socket.conn.transport.name})`
      );

      // Real-time multi-tenant and governance rooms
      if (user.isSuperAdmin) {
        socket.join('room:master_admin');
      }

      if (user.role === 'ADMIN') {
        socket.join('room:company_admins');
        socket.join(`company:${user.userId}`);
      } else if (user.adminId) {
        socket.join(`company:${user.adminId}`);
      }

      socket.join('room:workspace');

      // Send initial list of all online users to this socket
      socket.emit('online_users', Array.from(this.onlineUsers.keys()));

      // Allow clients to request a fresh online users snapshot on page/tab focus
      socket.on('get_online_users', () => {
        const onlineIds = Array.from(this.onlineUsers.keys());
        console.log(`[Socket Presence] get_online_users requested by ${user.fullName} -> ${onlineIds.length} online`);
        socket.emit('online_users', onlineIds);
      });

      // If user just transitioned to online, notify everyone
      if (wasOffline) {
        console.log(`[Socket Presence] User came online: ${user.fullName} (${user.userId})`);
        this.io?.emit('user_online', { userId: user.userId, fullName: user.fullName });
      }

      // Handle joining conversation rooms
      socket.on('join_conversation', async (conversationId: string) => {
        try {
          // Verify user is a member of this conversation or is Admin
          const membership = await prisma.conversationMembership.findUnique({
            where: {
              conversationId_userId: {
                conversationId,
                userId: user.userId,
              },
            },
          });

          if (membership || user.role === 'ADMIN') {
            socket.join(`conversation:${conversationId}`);
            console.log(`[Socket Chat] ${user.fullName} joined conversation:${conversationId}`);
            socket.emit('joined_conversation', { conversationId });
          } else {
            console.warn(`[Socket Chat] Unauthorized join_conversation by ${user.fullName} for ${conversationId}`);
            socket.emit('error', { message: 'Unauthorized conversation room' });
          }
        } catch (err: any) {
          console.error(`[Socket Chat] Failed join_conversation for ${conversationId}:`, err?.message || err);
          socket.emit('error', { message: 'Failed to join conversation room' });
        }
      });

      socket.on('leave_conversation', (conversationId: string) => {
        socket.leave(`conversation:${conversationId}`);
        console.log(`[Socket Chat] ${user.fullName} left conversation:${conversationId}`);
      });

      // Typing indicators
      socket.on('typing', ({ conversationId, isTyping }: { conversationId: string; isTyping: boolean }) => {
        console.log(`[Socket Chat] typing (${isTyping}) by ${user.fullName} in conversation:${conversationId}`);
        socket.to(`conversation:${conversationId}`).emit('user_typing', {
          conversationId,
          userId: user.userId,
          fullName: user.fullName,
          isTyping,
        });
      });

      // Real-time message seen / read acknowledgement
      socket.on('mark_seen', async ({ conversationId }: { conversationId: string }) => {
        try {
          if (!conversationId) return;

          await prisma.conversationMembership.updateMany({
            where: { conversationId, userId: user.userId },
            data: { lastReadAt: new Date() },
          });

          const updated = await prisma.message.updateMany({
            where: {
              conversationId,
              senderId: { not: user.userId },
              isSeen: false,
            },
            data: {
              isSeen: true,
              seenAt: new Date(),
            },
          });

          if (updated.count > 0) {
            console.log(
              `[Socket Chat] mark_seen by ${user.fullName} in conversation:${conversationId} (${updated.count} message(s))`
            );
            const seenPayload = {
              conversationId,
              readerId: user.userId,
              seenAt: new Date(),
            };
            socket.to(`conversation:${conversationId}`).emit('messages_seen', seenPayload);
            const otherMembers = await prisma.conversationMembership.findMany({
              where: { conversationId, userId: { not: user.userId } },
              select: { userId: true },
            });
            for (const m of otherMembers) {
              this.notifyUser(m.userId, 'messages_seen', seenPayload);
            }
          }

          // Automatically delete CHAT_MESSAGE notifications for this conversation since it was seen
          await prisma.notification.deleteMany({
            where: {
              userId: user.userId,
              type: NotificationType.CHAT_MESSAGE,
              link: { contains: conversationId },
            },
          }).catch(() => {});

          const unreadCount = await prisma.notification.count({
            where: { userId: user.userId, isRead: false },
          });
          SocketService.notifyUser(user.userId, 'unread_count', { unreadCount });
        } catch (err) {
          // ignore transient socket error
        }
      });

      socket.on('error', (err) => {
        console.error(`[Socket] Error for ${user.fullName} (${socket.id}):`, err);
      });

      socket.on('disconnect', (reason) => {
        console.log(
          `[Socket] User disconnected: ${user.fullName} (userId: ${user.userId}, socketId: ${socket.id}, reason: ${reason})`
        );
        const sockets = this.onlineUsers.get(user.userId);
        if (sockets) {
          sockets.delete(socket.id);
          if (sockets.size === 0) {
            this.onlineUsers.delete(user.userId);
            console.log(`[Socket Presence] User went offline: ${user.fullName} (${user.userId})`);
            this.io?.emit('user_offline', { userId: user.userId });
          }
        }
      });
    });

    return this.io;
  }

  static getIO(): Server | null {
    return this.io;
  }

  static getOnlineUserIds(): string[] {
    return Array.from(this.onlineUsers.keys());
  }

  static isUserOnline(userId: string): boolean {
    return this.onlineUsers.has(userId);
  }

  static notifyUser(userId: string, event: string, payload: any): void {
    if (this.io) {
      console.log(`[Socket Emit] -> user:${userId} | event="${event}"`);
      this.io.to(`user:${userId}`).emit(event, payload);
    }
  }

  static notifyMasterAdmins(event: string, payload: any): void {
    if (this.io) {
      console.log(`[Socket Emit] -> room:master_admin | event="${event}"`);
      this.io.to('room:master_admin').emit(event, payload);
    }
  }

  static notifyCompany(adminId: string | null | undefined, event: string, payload: any): void {
    if (this.io) {
      console.log(`[Socket Emit] -> company:${adminId || 'none'} | event="${event}"`);
      if (adminId) {
        this.io.to(`company:${adminId}`).emit(event, payload);
        this.io.to(`user:${adminId}`).emit(event, payload);
      }
      this.io.to('room:master_admin').emit(event, payload);
    }
  }

  static notifyWorkspace(event: string, payload: any): void {
    if (this.io) {
      console.log(`[Socket Emit] -> room:workspace | event="${event}"`);
      this.io.to('room:workspace').emit(event, payload);
    }
  }

  static broadcastToConversation(conversationId: string, event: string, payload: any): void {
    if (this.io) {
      console.log(`[Socket Emit] -> conversation:${conversationId} | event="${event}"`);
      this.io.to(`conversation:${conversationId}`).emit(event, payload);
    }
  }

  static broadcastToAll(event: string, payload: any): void {
    if (this.io) {
      console.log(`[Socket Emit] -> ALL | event="${event}"`);
      this.io.emit(event, payload);
    }
  }
}
