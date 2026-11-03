"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConversationController = void 0;
const prisma_1 = require("../database/prisma");
const socket_service_1 = require("../services/socket.service");
const notification_service_1 = require("../services/notification.service");
const client_1 = require("@prisma/client");
class ConversationController {
    // List all conversations for current user (direct messages and project channels)
    static async listConversations(req, res, next) {
        try {
            const userId = req.user.userId;
            // Find conversations where user is a member or project chat for authorized projects
            const conversations = await prisma_1.prisma.conversation.findMany({
                where: {
                    memberships: {
                        some: { userId },
                    },
                },
                include: {
                    project: {
                        select: { id: true, name: true, status: true },
                    },
                    memberships: {
                        include: {
                            user: {
                                select: { id: true, fullName: true, avatarUrl: true, email: true, jobTitle: true },
                            },
                        },
                    },
                    messages: {
                        take: 1,
                        orderBy: { createdAt: 'desc' },
                        include: {
                            sender: {
                                select: { id: true, fullName: true },
                            },
                        },
                    },
                },
                orderBy: { updatedAt: 'desc' },
            });
            const conversationsWithUnread = await Promise.all(conversations.map(async (c) => {
                const userMembership = c.memberships.find((m) => m.userId === userId);
                const lastRead = userMembership?.lastReadAt;
                let unreadCount = 0;
                if (lastRead) {
                    unreadCount = await prisma_1.prisma.message.count({
                        where: {
                            conversationId: c.id,
                            senderId: { not: userId },
                            createdAt: { gt: lastRead },
                        },
                    });
                }
                else {
                    unreadCount = await prisma_1.prisma.message.count({
                        where: {
                            conversationId: c.id,
                            senderId: { not: userId },
                        },
                    });
                }
                const otherMembers = c.memberships.filter((m) => m.userId !== userId);
                const lastMsg = c.messages?.[0];
                let updatedMessages = c.messages;
                if (lastMsg && lastMsg.senderId === userId && !lastMsg.isSeen && otherMembers.length > 0) {
                    const isRead = otherMembers.some((om) => om.lastReadAt && new Date(om.lastReadAt) >= new Date(lastMsg.createdAt));
                    if (isRead) {
                        updatedMessages = [{ ...lastMsg, isSeen: true }];
                    }
                }
                return {
                    ...c,
                    messages: updatedMessages,
                    unreadCount,
                };
            }));
            const totalUnread = conversationsWithUnread.reduce((acc, curr) => acc + curr.unreadCount, 0);
            res.json({
                success: true,
                data: {
                    conversations: conversationsWithUnread,
                    totalUnread,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Get or create direct conversation with another member
    static async getOrCreateDirectConversation(req, res, next) {
        try {
            const currentUserId = req.user.userId;
            const { targetUserId } = req.body;
            if (!targetUserId || targetUserId === currentUserId) {
                res.status(400).json({ success: false, error: { message: 'Invalid target user' } });
                return;
            }
            // Check if target user exists and is active
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id: targetUserId },
                select: { id: true, fullName: true, avatarUrl: true, status: true, adminId: true, role: true, isSuperAdmin: true },
            });
            if (!targetUser || targetUser.status === 'SUSPENDED') {
                res.status(404).json({ success: false, error: { message: 'Target user not found or account is suspended' } });
                return;
            }
            // Multi-tenant check: Prevent cross-company chat
            if (!req.user.isSuperAdmin) {
                const currentUserRecord = await prisma_1.prisma.user.findUnique({
                    where: { id: currentUserId },
                    select: { role: true, adminId: true },
                });
                const isSameCompany = (currentUserRecord?.role === client_1.Role.ADMIN && targetUser.adminId === currentUserId) ||
                    (currentUserRecord?.role === client_1.Role.USER &&
                        (targetUser.id === currentUserRecord.adminId || targetUser.adminId === currentUserRecord.adminId)) ||
                    targetUser.isSuperAdmin;
                if (!isSameCompany) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Cross-company direct messaging is not permitted.' },
                    });
                    return;
                }
            }
            // Check for existing direct conversation between these two users
            const existing = await prisma_1.prisma.conversation.findFirst({
                where: {
                    type: client_1.ConversationType.DIRECT,
                    AND: [
                        { memberships: { some: { userId: currentUserId } } },
                        { memberships: { some: { userId: targetUserId } } },
                    ],
                },
                include: {
                    memberships: {
                        include: {
                            user: { select: { id: true, fullName: true, avatarUrl: true, email: true } },
                        },
                    },
                },
            });
            if (existing) {
                res.json({ success: true, data: { conversation: existing } });
                return;
            }
            // Create new direct conversation
            const conversation = await prisma_1.prisma.conversation.create({
                data: {
                    type: client_1.ConversationType.DIRECT,
                    memberships: {
                        create: [{ userId: currentUserId }, { userId: targetUserId }],
                    },
                },
                include: {
                    memberships: {
                        include: {
                            user: { select: { id: true, fullName: true, avatarUrl: true, email: true } },
                        },
                    },
                },
            });
            res.status(201).json({
                success: true,
                data: { conversation },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Get message history for a conversation
    static async getMessages(req, res, next) {
        try {
            const id = req.params.id;
            const userId = req.user.userId;
            const page = parseInt(req.query.page) || 1;
            const limit = parseInt(req.query.limit) || 50;
            // Verify membership
            const membership = await prisma_1.prisma.conversationMembership.findUnique({
                where: {
                    conversationId_userId: {
                        conversationId: id,
                        userId,
                    },
                },
            });
            if (!membership && req.user.role !== 'ADMIN') {
                res.status(403).json({ success: false, error: { message: 'Access denied to this conversation' } });
                return;
            }
            const [total, messages] = await Promise.all([
                prisma_1.prisma.message.count({ where: { conversationId: id } }),
                prisma_1.prisma.message.findMany({
                    where: { conversationId: id },
                    include: {
                        sender: {
                            select: { id: true, fullName: true, avatarUrl: true, role: true },
                        },
                    },
                    orderBy: { createdAt: 'desc' },
                    skip: (page - 1) * limit,
                    take: limit,
                }),
            ]);
            // Update user's lastReadAt
            await prisma_1.prisma.conversationMembership.updateMany({
                where: { conversationId: id, userId },
                data: { lastReadAt: new Date() },
            });
            // Mark unseen messages sent by other participants as seen
            const updatedSeen = await prisma_1.prisma.message.updateMany({
                where: {
                    conversationId: id,
                    senderId: { not: userId },
                    isSeen: false,
                },
                data: {
                    isSeen: true,
                    seenAt: new Date(),
                },
            });
            if (updatedSeen.count > 0) {
                socket_service_1.SocketService.broadcastToConversation(id, 'messages_seen', {
                    conversationId: id,
                    readerId: userId,
                    seenAt: new Date(),
                });
            }
            // Automatically delete CHAT_MESSAGE notifications for this conversation since the user is in the chat viewing messages
            await prisma_1.prisma.notification.deleteMany({
                where: {
                    userId,
                    type: client_1.NotificationType.CHAT_MESSAGE,
                    link: { contains: id },
                },
            }).catch(() => { });
            // Recalculate unread notification count and broadcast
            const unreadCount = await prisma_1.prisma.notification.count({
                where: { userId, isRead: false },
            });
            socket_service_1.SocketService.notifyUser(userId, 'unread_count', { unreadCount });
            // Fetch other members' lastReadAt to accurately flag messages as seen
            const otherMembers = await prisma_1.prisma.conversationMembership.findMany({
                where: { conversationId: id, userId: { not: userId } },
                select: { userId: true, lastReadAt: true },
            });
            const formattedMessages = messages.reverse().map((m) => {
                let isSeen = m.isSeen;
                if (!isSeen && otherMembers.length > 0) {
                    const hasBeenRead = otherMembers.some((om) => om.lastReadAt && new Date(om.lastReadAt) >= new Date(m.createdAt));
                    if (hasBeenRead) {
                        isSeen = true;
                    }
                }
                return {
                    ...m,
                    isSeen,
                };
            });
            res.json({
                success: true,
                data: {
                    messages: formattedMessages, // chronologically ordered for client view
                    pagination: {
                        page,
                        limit,
                        total,
                        pages: Math.ceil(total / limit),
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Mark all messages in a conversation as seen
    static async markAsRead(req, res, next) {
        try {
            const id = req.params.id;
            const userId = req.user.userId;
            await prisma_1.prisma.conversationMembership.updateMany({
                where: { conversationId: id, userId },
                data: { lastReadAt: new Date() },
            });
            const updatedSeen = await prisma_1.prisma.message.updateMany({
                where: {
                    conversationId: id,
                    senderId: { not: userId },
                    isSeen: false,
                },
                data: {
                    isSeen: true,
                    seenAt: new Date(),
                },
            });
            if (updatedSeen.count > 0) {
                socket_service_1.SocketService.broadcastToConversation(id, 'messages_seen', {
                    conversationId: id,
                    readerId: userId,
                    seenAt: new Date(),
                });
            }
            // Automatically delete CHAT_MESSAGE notifications for this conversation since messages are seen
            await prisma_1.prisma.notification.deleteMany({
                where: {
                    userId,
                    type: client_1.NotificationType.CHAT_MESSAGE,
                    link: { contains: id },
                },
            }).catch(() => { });
            const unreadCount = await prisma_1.prisma.notification.count({
                where: { userId, isRead: false },
            });
            socket_service_1.SocketService.notifyUser(userId, 'unread_count', { unreadCount });
            res.json({ success: true });
        }
        catch (error) {
            next(error);
        }
    }
    // Send a message in a conversation
    static async sendMessage(req, res, next) {
        try {
            const id = req.params.id;
            const { content, attachmentUrl } = req.body;
            const userId = req.user.userId;
            const cleanContent = content ? content.trim() : '';
            if (!cleanContent && !attachmentUrl) {
                res.status(400).json({ success: false, error: { message: 'Message content or an attachment is required' } });
                return;
            }
            // Verify membership
            const membership = await prisma_1.prisma.conversationMembership.findUnique({
                where: {
                    conversationId_userId: {
                        conversationId: id,
                        userId,
                    },
                },
            });
            if (!membership && req.user.role !== 'ADMIN') {
                res.status(403).json({ success: false, error: { message: 'Not a member of this conversation' } });
                return;
            }
            const message = await prisma_1.prisma.message.create({
                data: {
                    conversationId: id,
                    senderId: userId,
                    content: cleanContent || 'Sent an attachment',
                    attachmentUrl: attachmentUrl || null,
                },
                include: {
                    sender: {
                        select: { id: true, fullName: true, avatarUrl: true, role: true },
                    },
                },
            });
            // Update conversation updatedAt
            await prisma_1.prisma.conversation.update({
                where: { id },
                data: { updatedAt: new Date() },
            });
            // Broadcast message to conversation room via Socket.IO
            socket_service_1.SocketService.broadcastToConversation(id, 'new_message', message);
            // Notify other members
            const otherMembers = await prisma_1.prisma.conversationMembership.findMany({
                where: {
                    conversationId: id,
                    userId: { not: userId },
                },
                select: { userId: true },
            });
            const snippet = (cleanContent || 'Sent an attachment').substring(0, 100);
            for (const m of otherMembers) {
                // Direct socket delivery to recipient's private user channel
                socket_service_1.SocketService.notifyUser(m.userId, 'new_message', message);
                socket_service_1.SocketService.notifyUser(m.userId, 'chat_notification', {
                    conversationId: id,
                    messageId: message.id,
                    senderId: userId,
                    senderName: req.user.fullName,
                    snippet,
                });
                // Persist in-app notification, deliver Web Push, and sync unread counter
                await notification_service_1.NotificationService.create({
                    userId: m.userId,
                    actorId: userId,
                    title: `💬 ${req.user.fullName}`,
                    message: snippet,
                    type: client_1.NotificationType.CHAT_MESSAGE,
                    link: `/chat?c=${id}`,
                    priority: 'NORMAL',
                    metadata: {
                        conversationId: id,
                        messageId: message.id,
                        senderId: userId,
                    },
                }).catch((err) => {
                    console.warn('[SendMessage] NotificationService.create error:', err);
                });
            }
            res.status(201).json({
                success: true,
                data: { message },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Create a new group conversation
    static async createGroupConversation(req, res, next) {
        try {
            if (req.user.role !== client_1.Role.ADMIN && !req.user.isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only administrators can create group channels.' },
                });
                return;
            }
            const currentUserId = req.user.userId;
            const { title, memberIds } = req.body;
            if (!title || !title.trim()) {
                res.status(400).json({ success: false, error: { message: 'Group title is required' } });
                return;
            }
            if (!Array.isArray(memberIds) || memberIds.length === 0) {
                res.status(400).json({ success: false, error: { message: 'At least one member must be selected' } });
                return;
            }
            // Collect unique member IDs including current user
            const uniqueMemberIds = Array.from(new Set([currentUserId, ...memberIds]));
            // Verify users exist and are active
            const validUsers = await prisma_1.prisma.user.findMany({
                where: {
                    id: { in: uniqueMemberIds },
                    status: { not: 'SUSPENDED' },
                },
                select: { id: true },
            });
            const validUserIds = validUsers.map((u) => u.id);
            if (!validUserIds.includes(currentUserId)) {
                validUserIds.push(currentUserId);
            }
            const conversation = await prisma_1.prisma.conversation.create({
                data: {
                    type: client_1.ConversationType.GROUP,
                    title: title.trim(),
                    memberships: {
                        create: validUserIds.map((uid) => ({ userId: uid })),
                    },
                },
                include: {
                    project: {
                        select: { id: true, name: true, status: true },
                    },
                    memberships: {
                        include: {
                            user: {
                                select: { id: true, fullName: true, avatarUrl: true, email: true, jobTitle: true, role: true },
                            },
                        },
                    },
                    messages: {
                        take: 1,
                        orderBy: { createdAt: 'desc' },
                        include: {
                            sender: {
                                select: { id: true, fullName: true },
                            },
                        },
                    },
                },
            });
            // Notify all other members about the new group conversation
            for (const uid of validUserIds) {
                if (uid !== currentUserId) {
                    socket_service_1.SocketService.notifyUser(uid, 'new_conversation', conversation);
                }
            }
            res.status(201).json({
                success: true,
                data: { conversation },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Add members to an existing group conversation
    static async addMembers(req, res, next) {
        try {
            if (req.user.role !== client_1.Role.ADMIN && !req.user.isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only administrators can add members to group channels.' },
                });
                return;
            }
            const id = req.params.id;
            const currentUserId = req.user.userId;
            const { userIds } = req.body;
            if (!Array.isArray(userIds) || userIds.length === 0) {
                res.status(400).json({ success: false, error: { message: 'userIds array is required' } });
                return;
            }
            const conversation = await prisma_1.prisma.conversation.findUnique({
                where: { id },
                include: { memberships: true },
            });
            if (!conversation) {
                res.status(404).json({ success: false, error: { message: 'Conversation not found' } });
                return;
            }
            const isMember = conversation.memberships.some((m) => m.userId === currentUserId);
            if (!isMember && req.user.role !== 'ADMIN') {
                res.status(403).json({ success: false, error: { message: 'You are not a member of this conversation' } });
                return;
            }
            const existingMemberIds = new Set(conversation.memberships.map((m) => m.userId));
            const newMemberIds = userIds.filter((uid) => !existingMemberIds.has(uid));
            if (newMemberIds.length > 0) {
                await prisma_1.prisma.conversationMembership.createMany({
                    data: newMemberIds.map((uid) => ({
                        conversationId: id,
                        userId: uid,
                    })),
                    skipDuplicates: true,
                });
                socket_service_1.SocketService.broadcastToConversation(id, 'members_updated', { conversationId: id });
                for (const uid of newMemberIds) {
                    socket_service_1.SocketService.notifyUser(uid, 'new_conversation', { id });
                }
            }
            const updated = await prisma_1.prisma.conversation.findUnique({
                where: { id },
                include: {
                    project: { select: { id: true, name: true, status: true } },
                    memberships: {
                        include: {
                            user: { select: { id: true, fullName: true, avatarUrl: true, email: true, jobTitle: true, role: true } },
                        },
                    },
                },
            });
            res.json({
                success: true,
                data: { conversation: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Leave a group conversation
    static async leaveConversation(req, res, next) {
        try {
            const id = req.params.id;
            const currentUserId = req.user.userId;
            const conversation = await prisma_1.prisma.conversation.findUnique({
                where: { id },
            });
            if (!conversation) {
                res.status(404).json({ success: false, error: { message: 'Conversation not found' } });
                return;
            }
            if (conversation.type === client_1.ConversationType.DIRECT) {
                res.status(400).json({ success: false, error: { message: 'Cannot leave a direct conversation' } });
                return;
            }
            await prisma_1.prisma.conversationMembership.deleteMany({
                where: {
                    conversationId: id,
                    userId: currentUserId,
                },
            });
            socket_service_1.SocketService.broadcastToConversation(id, 'member_left', {
                conversationId: id,
                userId: currentUserId,
                userName: req.user.fullName,
            });
            res.json({
                success: true,
                data: { message: 'You have left the conversation' },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.ConversationController = ConversationController;
