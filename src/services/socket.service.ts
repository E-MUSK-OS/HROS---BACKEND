import { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import { AuthService, TokenPayload } from './auth.service';
import { prisma } from '../database/prisma';
import { NotificationType } from '@prisma/client';
import { config, isAllowedOrigin } from '../config';

interface AuthenticatedSocket extends Socket {
  user?: TokenPayload;
}

const isSocketDebug = (): boolean =>
  process.env.SOCKET_DEBUG === 'true' || config.env !== 'production';

function socketLog(event: string, meta: Record<string, unknown> = {}): void {
  if (!isSocketDebug()) return;
  console.info(
    `[${new Date().toISOString()}] [Socket] ${event}`,
    JSON.stringify(meta)
  );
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
          console.warn(`[Socket CORS] Blocked origin: ${origin}`);
          return callback(new Error(`CORS blocked for origin: ${origin}`));
        },
        credentials: true,
      },
      pingTimeout: 30000,
      pingInterval: 25000,
      transports: ['polling', 'websocket'],
    });

    socketLog('server_initialized', {
      env: config.env,
      transports: ['polling', 'websocket'],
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
      socketLog('user_connected', {
        socketId: socket.id,
        userId: user.userId,
        role: user.role,
        roomId: `user:${user.userId}`,
        transport: socket.conn.transport.name,
        origin: socket.handshake.headers.origin || 'none',
      });
      socket.conn.on('upgrade', (transport) => {
        socketLog('transport_upgraded', {
          socketId: socket.id,
          userId: user.userId,
          transport: transport.name,
        });
      });
      socket.conn.on('close', (reason) => {
        socketLog('transport_closed', {
          socketId: socket.id,
          userId: user.userId,
          reason,
        });
      });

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
        socketLog('get_online_users', {
          socketId: socket.id,
          userId: user.userId,
          onlineCount: onlineIds.length,
        });
        socket.emit('online_users', onlineIds);
      });

      // If user just transitioned to online, notify everyone
      if (wasOffline) {
        socketLog('user_online', { userId: user.userId, role: user.role });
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
            socketLog('join_conversation', {
              socketId: socket.id,
              userId: user.userId,
              role: user.role,
              roomId: `conversation:${conversationId}`,
              conversationId,
            });
            socket.emit('joined_conversation', { conversationId });
          } else {
            console.warn(
              `[${new Date().toISOString()}] [Socket] unauthorized_join_conversation userId=${user.userId} conversationId=${conversationId}`
            );
            socket.emit('error', { message: 'Unauthorized conversation room' });
          }
        } catch (err: any) {
          console.error(
            `[${new Date().toISOString()}] [Socket] join_conversation_error conversationId=${conversationId}:`,
            err?.message || err
          );
          socket.emit('error', { message: 'Failed to join conversation room' });
        }
      });

      socket.on('leave_conversation', (conversationId: string) => {
        socket.leave(`conversation:${conversationId}`);
        socketLog('leave_conversation', {
          socketId: socket.id,
          userId: user.userId,
          roomId: `conversation:${conversationId}`,
          conversationId,
        });
      });

      // Typing indicators
      socket.on('typing', ({ conversationId, isTyping }: { conversationId: string; isTyping: boolean }) => {
        socketLog('typing', {
          socketId: socket.id,
          userId: user.userId,
          roomId: `conversation:${conversationId}`,
          conversationId,
          isTyping,
        });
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
            socketLog('mark_seen', {
              socketId: socket.id,
              userId: user.userId,
              role: user.role,
              roomId: `conversation:${conversationId}`,
              conversationId,
              updatedCount: updated.count,
            });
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
          SocketService.notifyUser(user.userId, 'chat_read', { conversationId, readerId: user.userId });
        } catch (err) {
          // ignore transient socket error
        }
      });

      socket.on('error', (err) => {
        console.error(`[Socket] Error for ${user.fullName} (${socket.id}):`, err);
      });

      socket.on('disconnect', (reason) => {
        socketLog('user_disconnected', {
          socketId: socket.id,
          userId: user.userId,
          role: user.role,
          reason,
        });
        const sockets = this.onlineUsers.get(user.userId);
        if (sockets) {
          sockets.delete(socket.id);
          if (sockets.size === 0) {
            this.onlineUsers.delete(user.userId);
            socketLog('user_offline', { userId: user.userId, role: user.role });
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
      socketLog('emit_user', {
        event,
        recipientId: userId,
        roomId: `user:${userId}`,
        conversationId: payload?.conversationId,
        senderId: payload?.senderId,
      });
      this.io.to(`user:${userId}`).emit(event, payload);
    } else {
      console.warn(`[Socket Warn] Cannot emit "${event}" to user:${userId} — Socket.IO server not initialized`);
    }
  }

  static notifyMasterAdmins(event: string, payload: any): void {
    if (this.io) {
      socketLog('emit_master_admin', { event, roomId: 'room:master_admin' });
      this.io.to('room:master_admin').emit(event, payload);
    } else {
      console.warn(`[Socket Warn] Cannot emit "${event}" to room:master_admin — Socket.IO server not initialized`);
    }
  }

  static notifyCompany(adminId: string | null | undefined, event: string, payload: any): void {
    if (this.io) {
      socketLog('emit_company', { event, roomId: `company:${adminId || 'none'}` });
      if (adminId) {
        this.io.to(`company:${adminId}`).emit(event, payload);
        this.io.to(`user:${adminId}`).emit(event, payload);
      }
      this.io.to('room:master_admin').emit(event, payload);
    } else {
      console.warn(`[Socket Warn] Cannot emit "${event}" to company:${adminId || 'none'} — Socket.IO server not initialized`);
    }
  }

  static notifyWorkspace(event: string, payload: any): void {
    if (this.io) {
      socketLog('emit_workspace', { event, roomId: 'room:workspace' });
      this.io.to('room:workspace').emit(event, payload);
    } else {
      console.warn(`[Socket Warn] Cannot emit "${event}" to room:workspace — Socket.IO server not initialized`);
    }
  }

  static broadcastToConversation(conversationId: string, event: string, payload: any): void {
    if (this.io) {
      socketLog('emit_conversation', {
        event,
        roomId: `conversation:${conversationId}`,
        conversationId,
        senderId: payload?.senderId,
      });
      this.io.to(`conversation:${conversationId}`).emit(event, payload);
    } else {
      console.warn(`[Socket Warn] Cannot emit "${event}" to conversation:${conversationId} — Socket.IO server not initialized`);
    }
  }

  static broadcastToAll(event: string, payload: any): void {
    if (this.io) {
      socketLog('emit_all', { event, roomId: 'ALL' });
      this.io.emit(event, payload);
    } else {
      console.warn(`[Socket Warn] Cannot emit "${event}" to ALL — Socket.IO server not initialized`);
    }
  }
}
