"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SocketService = void 0;
const socket_io_1 = require("socket.io");
const auth_service_1 = require("./auth.service");
const prisma_1 = require("../database/prisma");
const client_1 = require("@prisma/client");
const config_1 = require("../config");
class SocketService {
    static io = null;
    static onlineUsers = new Map(); // userId -> Set of socketIds
    static init(server) {
        this.io = new socket_io_1.Server(server, {
            cors: {
                origin: (origin, callback) => {
                    if ((0, config_1.isAllowedOrigin)(origin)) {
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
        // Authentication middleware
        this.io.use((socket, next) => {
            let token = socket.handshake.auth?.token ||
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
                return next(new Error('Authentication required for WebSocket connection'));
            }
            const decoded = auth_service_1.AuthService.verifyToken(token);
            if (!decoded) {
                return next(new Error('Invalid or expired token'));
            }
            socket.user = decoded;
            next();
        });
        this.io.on('connection', (socket) => {
            const user = socket.user;
            if (!user) {
                socket.disconnect();
                return;
            }
            // Track online user presence
            const userSockets = this.onlineUsers.get(user.userId) || new Set();
            const wasOffline = userSockets.size === 0;
            userSockets.add(socket.id);
            this.onlineUsers.set(user.userId, userSockets);
            // Join user to personal room for direct notifications
            socket.join(`user:${user.userId}`);
            console.log(`[Socket] User connected: ${user.fullName} (${user.userId})`);
            // Real-time multi-tenant and governance rooms
            if (user.isSuperAdmin) {
                socket.join('room:master_admin');
            }
            if (user.role === 'ADMIN') {
                socket.join('room:company_admins');
                socket.join(`company:${user.userId}`);
            }
            else if (user.adminId) {
                socket.join(`company:${user.adminId}`);
            }
            socket.join('room:workspace');
            // Send initial list of all online users to this socket
            socket.emit('online_users', Array.from(this.onlineUsers.keys()));
            // If user just transitioned to online, notify everyone
            if (wasOffline) {
                this.io?.emit('user_online', { userId: user.userId, fullName: user.fullName });
            }
            // Handle joining conversation rooms
            socket.on('join_conversation', async (conversationId) => {
                try {
                    // Verify user is a member of this conversation or is Admin
                    const membership = await prisma_1.prisma.conversationMembership.findUnique({
                        where: {
                            conversationId_userId: {
                                conversationId,
                                userId: user.userId,
                            },
                        },
                    });
                    if (membership || user.role === 'ADMIN') {
                        socket.join(`conversation:${conversationId}`);
                        socket.emit('joined_conversation', { conversationId });
                    }
                    else {
                        socket.emit('error', { message: 'Unauthorized conversation room' });
                    }
                }
                catch (err) {
                    socket.emit('error', { message: 'Failed to join conversation room' });
                }
            });
            socket.on('leave_conversation', (conversationId) => {
                socket.leave(`conversation:${conversationId}`);
            });
            // Typing indicators
            socket.on('typing', ({ conversationId, isTyping }) => {
                socket.to(`conversation:${conversationId}`).emit('user_typing', {
                    conversationId,
                    userId: user.userId,
                    fullName: user.fullName,
                    isTyping,
                });
            });
            // Real-time message seen / read acknowledgement
            socket.on('mark_seen', async ({ conversationId }) => {
                try {
                    if (!conversationId)
                        return;
                    await prisma_1.prisma.conversationMembership.updateMany({
                        where: { conversationId, userId: user.userId },
                        data: { lastReadAt: new Date() },
                    });
                    const updated = await prisma_1.prisma.message.updateMany({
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
                        socket.to(`conversation:${conversationId}`).emit('messages_seen', {
                            conversationId,
                            readerId: user.userId,
                            seenAt: new Date(),
                        });
                    }
                    // Automatically delete CHAT_MESSAGE notifications for this conversation since it was seen
                    await prisma_1.prisma.notification.deleteMany({
                        where: {
                            userId: user.userId,
                            type: client_1.NotificationType.CHAT_MESSAGE,
                            link: { contains: conversationId },
                        },
                    }).catch(() => { });
                    const unreadCount = await prisma_1.prisma.notification.count({
                        where: { userId: user.userId, isRead: false },
                    });
                    SocketService.notifyUser(user.userId, 'unread_count', { unreadCount });
                }
                catch (err) {
                    // ignore transient socket error
                }
            });
            socket.on('disconnect', () => {
                console.log(`[Socket] User disconnected: ${user.fullName}`);
                const sockets = this.onlineUsers.get(user.userId);
                if (sockets) {
                    sockets.delete(socket.id);
                    if (sockets.size === 0) {
                        this.onlineUsers.delete(user.userId);
                        this.io?.emit('user_offline', { userId: user.userId });
                    }
                }
            });
        });
        return this.io;
    }
    static getIO() {
        return this.io;
    }
    static getOnlineUserIds() {
        return Array.from(this.onlineUsers.keys());
    }
    static isUserOnline(userId) {
        return this.onlineUsers.has(userId);
    }
    static notifyUser(userId, event, payload) {
        if (this.io) {
            this.io.to(`user:${userId}`).emit(event, payload);
        }
    }
    static notifyMasterAdmins(event, payload) {
        if (this.io) {
            this.io.to('room:master_admin').emit(event, payload);
        }
    }
    static notifyCompany(adminId, event, payload) {
        if (this.io) {
            if (adminId) {
                this.io.to(`company:${adminId}`).emit(event, payload);
                this.io.to(`user:${adminId}`).emit(event, payload);
            }
            this.io.to('room:master_admin').emit(event, payload);
        }
    }
    static notifyWorkspace(event, payload) {
        if (this.io) {
            this.io.to('room:workspace').emit(event, payload);
        }
    }
    static broadcastToConversation(conversationId, event, payload) {
        if (this.io) {
            this.io.to(`conversation:${conversationId}`).emit(event, payload);
        }
    }
    static broadcastToAll(event, payload) {
        if (this.io) {
            this.io.emit(event, payload);
        }
    }
}
exports.SocketService = SocketService;
