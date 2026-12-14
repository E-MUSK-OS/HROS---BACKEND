"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConversationController = void 0;
const prisma_1 = require("../database/prisma");
const socket_service_1 = require("../services/socket.service");
const ensureSupervisorSchema_1 = require("../database/ensureSupervisorSchema");
const notification_service_1 = require("../services/notification.service");
const client_1 = require("@prisma/client");
// Resilient wrapper to ensure complete forward-compatibility across IDE language servers and generated schemas
const db = prisma_1.prisma;
class ConversationController {
    // List all conversations for current user (direct messages and project channels)
    static async listConversations(req, res, next) {
        try {
            const userId = req.user.userId;
            // Fetch conversations and unread counts in parallel (single grouped query instead of N+1 counts)
            const [conversations, unreadRows] = await Promise.all([
                prisma_1.prisma.conversation.findMany({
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
                    orderBy: { updatedAt: 'desc' },
                }),
                prisma_1.prisma.$queryRaw `
          SELECT m."conversationId", COUNT(*)::int AS "unreadCount"
          FROM "Message" m
          INNER JOIN "ConversationMembership" cm ON cm."conversationId" = m."conversationId"
          WHERE cm."userId" = ${userId}
            AND m."senderId" <> ${userId}
            AND (cm."lastReadAt" IS NULL OR m."createdAt" > cm."lastReadAt")
          GROUP BY m."conversationId"
        `,
            ]);
            const unreadMap = new Map();
            for (const row of unreadRows) {
                unreadMap.set(row.conversationId, Number(row.unreadCount || 0));
            }
            const participantIds = Array.from(new Set(conversations.flatMap((c) => c.memberships.map((m) => m.user.id))));
            const supMap = await (0, ensureSupervisorSchema_1.getUserSupervisorMap)(participantIds);
            const conversationsWithUnread = conversations.map((c) => {
                const unreadCount = unreadMap.get(c.id) || 0;
                const enrichedMemberships = c.memberships.map((m) => ({
                    ...m,
                    user: {
                        ...m.user,
                        isSupervisor: supMap.get(m.user.id) ?? false,
                    },
                }));
                const otherMembers = enrichedMemberships.filter((m) => m.userId !== userId);
                const lastMsg = c.messages?.[0];
                let updatedMessages = c.messages;
                if (lastMsg) {
                    let sanitizedLastMsg = { ...lastMsg };
                    if (sanitizedLastMsg.isDeleted) {
                        sanitizedLastMsg.content = 'This message was deleted';
                        sanitizedLastMsg.attachmentUrl = null;
                    }
                    if (sanitizedLastMsg.senderId === userId && !sanitizedLastMsg.isSeen && otherMembers.length > 0) {
                        const isRead = otherMembers.some((om) => om.lastReadAt && new Date(om.lastReadAt) >= new Date(lastMsg.createdAt));
                        if (isRead) {
                            sanitizedLastMsg.isSeen = true;
                        }
                    }
                    updatedMessages = [sanitizedLastMsg];
                }
                return {
                    ...c,
                    memberships: enrichedMemberships,
                    messages: updatedMessages,
                    unreadCount,
                };
            });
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
                            user: { select: { id: true, fullName: true, avatarUrl: true, email: true, role: true } },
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
                            user: { select: { id: true, fullName: true, avatarUrl: true, email: true, role: true } },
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
            // Verify conversation exists
            const conversation = await prisma_1.prisma.conversation.findUnique({
                where: { id },
                select: { id: true },
            });
            if (!conversation) {
                res.status(404).json({ success: false, error: { message: 'Conversation not found' } });
                return;
            }
            // Verify membership
            const membership = await db.conversationMembership.findFirst({
                where: {
                    conversationId: id,
                    userId,
                },
            });
            const isPrivileged = req.user.role === client_1.Role.ADMIN || Boolean(req.user.isSuperAdmin);
            if (!membership && !isPrivileged) {
                res.status(403).json({ success: false, error: { message: 'Access denied to this conversation' } });
                return;
            }
            const messageWhere = {
                conversationId: id,
                deletedForUsers: {
                    none: { userId },
                },
            };
            const [total, messages] = await Promise.all([
                db.message.count({ where: messageWhere }),
                db.message.findMany({
                    where: messageWhere,
                    include: {
                        sender: {
                            select: { id: true, fullName: true, avatarUrl: true, role: true },
                        },
                        replyTo: {
                            select: {
                                id: true,
                                content: true,
                                attachmentUrl: true,
                                isDeleted: true,
                                sender: {
                                    select: { id: true, fullName: true, avatarUrl: true },
                                },
                            },
                        },
                        reactions: {
                            include: {
                                user: {
                                    select: { id: true, fullName: true, avatarUrl: true, role: true, department: true, jobTitle: true },
                                },
                            },
                        },
                    },
                    orderBy: { createdAt: 'desc' },
                    skip: (page - 1) * limit,
                    take: limit,
                }),
            ]);
            // Update lastReadAt, mark unseen messages as seen, and clear CHAT_MESSAGE notifications in parallel
            const [, updatedSeen] = await Promise.all([
                prisma_1.prisma.conversationMembership.updateMany({
                    where: { conversationId: id, userId },
                    data: { lastReadAt: new Date() },
                }),
                prisma_1.prisma.message.updateMany({
                    where: {
                        conversationId: id,
                        senderId: { not: userId },
                        isSeen: false,
                    },
                    data: {
                        isSeen: true,
                        seenAt: new Date(),
                    },
                }),
                prisma_1.prisma.notification
                    .deleteMany({
                    where: {
                        userId,
                        type: client_1.NotificationType.CHAT_MESSAGE,
                        link: { contains: id },
                    },
                })
                    .catch(() => { }),
            ]);
            if (updatedSeen.count > 0) {
                socket_service_1.SocketService.broadcastToConversation(id, 'messages_seen', {
                    conversationId: id,
                    readerId: userId,
                    seenAt: new Date(),
                });
            }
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
                if (m.isDeleted) {
                    return {
                        ...m,
                        content: 'This message was deleted',
                        attachmentUrl: null,
                        reactions: [],
                        isSeen,
                    };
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
    // Get all media, documents, and links in a conversation (WhatsApp style)
    static async getConversationMedia(req, res, next) {
        try {
            const id = req.params.id;
            const userId = req.user.userId;
            // Verify membership or admin
            const membership = await db.conversationMembership.findFirst({
                where: { conversationId: id, userId },
            });
            const isPrivileged = req.user.role === client_1.Role.ADMIN || Boolean(req.user.isSuperAdmin);
            if (!membership && !isPrivileged) {
                res.status(403).json({ success: false, error: { message: 'Access denied' } });
                return;
            }
            const messages = await db.message.findMany({
                where: {
                    conversationId: id,
                    isDeleted: false,
                    deletedForUsers: {
                        none: { userId },
                    },
                    OR: [
                        { attachmentUrl: { not: null } },
                        { content: { contains: 'http' } },
                    ],
                },
                include: {
                    sender: {
                        select: { id: true, fullName: true, avatarUrl: true, role: true },
                    },
                },
                orderBy: { createdAt: 'desc' },
                take: 300,
            });
            res.json({
                success: true,
                data: {
                    messages,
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
            const { content, attachmentUrl, replyToId } = req.body;
            const userId = req.user.userId;
            const cleanContent = content ? content.trim() : '';
            if (!cleanContent && !attachmentUrl) {
                res.status(400).json({ success: false, error: { message: 'Message content or an attachment is required' } });
                return;
            }
            // Verify membership
            const membership = await db.conversationMembership.findFirst({
                where: {
                    conversationId: id,
                    userId,
                },
            });
            const isPrivileged = req.user.role === client_1.Role.ADMIN || Boolean(req.user.isSuperAdmin);
            if (!membership && !isPrivileged) {
                res.status(403).json({ success: false, error: { message: 'Not a member of this conversation' } });
                return;
            }
            // Validate replyToId if provided
            let validReplyToId = null;
            let originalReplyMessage = null;
            if (replyToId && typeof replyToId === 'string') {
                originalReplyMessage = await db.message.findFirst({
                    where: { id: replyToId, conversationId: id },
                    include: {
                        sender: {
                            select: { id: true, fullName: true, avatarUrl: true },
                        },
                    },
                });
                if (originalReplyMessage) {
                    validReplyToId = originalReplyMessage.id;
                }
            }
            // Prevent accidental rapid duplicate replies within 2 seconds
            if (cleanContent && !attachmentUrl && !validReplyToId) {
                const recentDuplicate = await db.message.findFirst({
                    where: {
                        conversationId: id,
                        senderId: userId,
                        content: cleanContent,
                        createdAt: {
                            gte: new Date(Date.now() - 2000),
                        },
                    },
                    include: {
                        sender: {
                            select: { id: true, fullName: true, avatarUrl: true, role: true },
                        },
                        replyTo: {
                            select: {
                                id: true,
                                content: true,
                                attachmentUrl: true,
                                isDeleted: true,
                                sender: {
                                    select: { id: true, fullName: true, avatarUrl: true },
                                },
                            },
                        },
                        reactions: {
                            include: {
                                user: {
                                    select: { id: true, fullName: true, avatarUrl: true, role: true, department: true, jobTitle: true },
                                },
                            },
                        },
                    },
                });
                if (recentDuplicate) {
                    res.status(200).json({
                        success: true,
                        data: { message: recentDuplicate, duplicate: true },
                    });
                    return;
                }
            }
            const message = await db.message.create({
                data: {
                    conversationId: id,
                    senderId: userId,
                    content: cleanContent || 'Sent an attachment',
                    attachmentUrl: attachmentUrl || null,
                    replyToId: validReplyToId,
                },
                include: {
                    sender: {
                        select: { id: true, fullName: true, avatarUrl: true, role: true },
                    },
                    replyTo: {
                        select: {
                            id: true,
                            content: true,
                            attachmentUrl: true,
                            isDeleted: true,
                            sender: {
                                select: { id: true, fullName: true, avatarUrl: true },
                            },
                        },
                    },
                    reactions: {
                        include: {
                            user: {
                                select: { id: true, fullName: true, avatarUrl: true },
                            },
                        },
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
                const isReplyingToThisMember = originalReplyMessage &&
                    originalReplyMessage.senderId === m.userId &&
                    originalReplyMessage.senderId !== userId;
                const notifTitle = isReplyingToThisMember
                    ? `💬 ${req.user.fullName} replied to your message`
                    : `💬 ${req.user.fullName}`;
                const notifMessage = isReplyingToThisMember
                    ? `"${(originalReplyMessage.content || 'attachment').substring(0, 30)}..." -> ${snippet}`
                    : snippet;
                socket_service_1.SocketService.notifyUser(m.userId, 'chat_notification', {
                    conversationId: id,
                    messageId: message.id,
                    senderId: userId,
                    senderName: req.user.fullName,
                    senderAvatarUrl: message.sender?.avatarUrl || null,
                    snippet: notifMessage,
                    isReply: isReplyingToThisMember,
                });
                // Persist in-app notification, deliver Web Push, and sync unread counter
                await notification_service_1.NotificationService.create({
                    userId: m.userId,
                    actorId: userId,
                    title: notifTitle,
                    message: notifMessage,
                    type: client_1.NotificationType.CHAT_MESSAGE,
                    link: `/chat?c=${id}`,
                    priority: 'NORMAL',
                    metadata: {
                        conversationId: id,
                        messageId: message.id,
                        senderId: userId,
                        senderName: req.user.fullName,
                        senderAvatarUrl: message.sender?.avatarUrl || null,
                        replyToId: validReplyToId,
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
    // React to a message (toggle emoji reaction)
    static async reactToMessage(req, res, next) {
        try {
            const conversationId = req.params.id;
            const messageId = req.params.messageId;
            const { emoji } = req.body;
            const userId = req.user.userId;
            // Verify conversation membership
            const membership = await db.conversationMembership.findFirst({
                where: {
                    conversationId,
                    userId,
                },
            });
            const isPrivileged = req.user.role === client_1.Role.ADMIN || Boolean(req.user.isSuperAdmin);
            if (!membership && !isPrivileged) {
                res.status(403).json({ success: false, error: { message: 'Access denied' } });
                return;
            }
            const message = await db.message.findFirst({
                where: { id: messageId, conversationId },
            });
            if (!message) {
                res.status(404).json({ success: false, error: { message: 'Message not found' } });
                return;
            }
            if (message.isDeleted) {
                res.status(400).json({ success: false, error: { message: 'Cannot react to a deleted message' } });
                return;
            }
            // Check existing reaction by this user on this message
            const existingReaction = await db.messageReaction.findFirst({
                where: {
                    messageId,
                    userId,
                },
            });
            if (existingReaction) {
                if (existingReaction.emoji === emoji) {
                    // Same emoji: toggle off (remove reaction)
                    await db.messageReaction.delete({
                        where: { id: existingReaction.id },
                    });
                }
                else {
                    // Different emoji: update to new emoji
                    await db.messageReaction.update({
                        where: { id: existingReaction.id },
                        data: { emoji },
                    });
                }
            }
            else {
                // Add new reaction
                await db.messageReaction.create({
                    data: {
                        messageId,
                        userId,
                        emoji,
                    },
                });
            }
            // Fetch all updated reactions for this message
            const reactions = await db.messageReaction.findMany({
                where: { messageId },
                include: {
                    user: {
                        select: { id: true, fullName: true, avatarUrl: true },
                    },
                },
                orderBy: { createdAt: 'asc' },
            });
            // Broadcast real-time update
            socket_service_1.SocketService.broadcastToConversation(conversationId, 'message_reaction_updated', {
                conversationId,
                messageId,
                reactions,
            });
            const members = await prisma_1.prisma.conversationMembership.findMany({
                where: { conversationId, userId: { not: userId } },
                select: { userId: true },
            });
            for (const m of members) {
                socket_service_1.SocketService.notifyUser(m.userId, 'message_reaction_updated', {
                    conversationId,
                    messageId,
                    reactions,
                });
            }
            // If a reaction was added or changed (not removed), notify the original message sender with desktop alert
            const isReactionActive = !existingReaction || existingReaction.emoji !== emoji;
            if (isReactionActive && message.senderId !== userId) {
                const snippet = (message.content || 'attachment').substring(0, 60);
                const notifTitle = `${emoji} ${req.user.fullName} reacted to your message`;
                const notifMessage = `"${snippet}"`;
                const userReaction = reactions.find((r) => r.userId === userId);
                socket_service_1.SocketService.notifyUser(message.senderId, 'chat_notification', {
                    conversationId,
                    messageId,
                    senderId: userId,
                    senderName: req.user.fullName,
                    senderAvatarUrl: userReaction?.user?.avatarUrl || undefined,
                    title: notifTitle,
                    snippet: notifMessage,
                    type: 'REACTION',
                });
                await notification_service_1.NotificationService.create({
                    userId: message.senderId,
                    actorId: userId,
                    title: notifTitle,
                    message: notifMessage,
                    type: client_1.NotificationType.CHAT_MESSAGE,
                    link: `/chat?c=${conversationId}`,
                    priority: 'NORMAL',
                    metadata: {
                        conversationId,
                        messageId,
                        emoji,
                        senderId: userId,
                        action: 'reaction',
                    },
                }).catch((err) => console.warn('[ReactMessage] Notification error:', err));
            }
            res.json({
                success: true,
                data: { messageId, reactions },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Edit a message
    static async editMessage(req, res, next) {
        try {
            const conversationId = req.params.id;
            const messageId = req.params.messageId;
            const { content } = req.body;
            const userId = req.user.userId;
            // Verify membership
            const membership = await db.conversationMembership.findFirst({
                where: {
                    conversationId,
                    userId,
                },
            });
            const isPrivileged = req.user.role === client_1.Role.ADMIN || Boolean(req.user.isSuperAdmin);
            if (!membership && !isPrivileged) {
                res.status(403).json({ success: false, error: { message: 'Access denied' } });
                return;
            }
            const message = await db.message.findFirst({
                where: { id: messageId, conversationId },
            });
            if (!message) {
                res.status(404).json({ success: false, error: { message: 'Message not found' } });
                return;
            }
            if (message.senderId !== userId) {
                res.status(403).json({ success: false, error: { message: 'You can only edit your own messages' } });
                return;
            }
            if (message.isDeleted) {
                res.status(400).json({ success: false, error: { message: 'Cannot edit a deleted message' } });
                return;
            }
            const trimmedContent = content ? content.trim() : '';
            if (!trimmedContent) {
                res.status(400).json({ success: false, error: { message: 'Message content cannot be empty' } });
                return;
            }
            // Preserve edit history
            const prevHistory = Array.isArray(message.editHistory) ? message.editHistory : [];
            const newHistory = [
                ...prevHistory,
                {
                    content: message.content,
                    editedAt: new Date().toISOString(),
                },
            ];
            const updated = await db.message.update({
                where: { id: messageId },
                data: {
                    content: trimmedContent,
                    isEdited: true,
                    editedAt: new Date(),
                    editHistory: newHistory,
                },
                include: {
                    sender: {
                        select: { id: true, fullName: true, avatarUrl: true, role: true },
                    },
                    replyTo: {
                        select: {
                            id: true,
                            content: true,
                            attachmentUrl: true,
                            isDeleted: true,
                            sender: {
                                select: { id: true, fullName: true, avatarUrl: true },
                            },
                        },
                    },
                    reactions: {
                        include: {
                            user: {
                                select: { id: true, fullName: true, avatarUrl: true },
                            },
                        },
                    },
                },
            });
            // Broadcast real-time update
            socket_service_1.SocketService.broadcastToConversation(conversationId, 'message_edited', updated);
            const members = await prisma_1.prisma.conversationMembership.findMany({
                where: { conversationId, userId: { not: userId } },
                select: { userId: true },
            });
            for (const m of members) {
                socket_service_1.SocketService.notifyUser(m.userId, 'message_edited', updated);
            }
            res.json({
                success: true,
                data: { message: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Delete a message (for_me or for_everyone)
    static async deleteMessage(req, res, next) {
        try {
            const conversationId = req.params.id;
            const messageId = req.params.messageId;
            const mode = (req.body?.mode || req.query?.mode || 'for_me');
            const userId = req.user.userId;
            // Verify membership
            const membership = await db.conversationMembership.findFirst({
                where: {
                    conversationId,
                    userId,
                },
            });
            const isPrivileged = req.user.role === client_1.Role.ADMIN || Boolean(req.user.isSuperAdmin);
            if (!membership && !isPrivileged) {
                res.status(403).json({ success: false, error: { message: 'Access denied' } });
                return;
            }
            const message = await db.message.findFirst({
                where: { id: messageId, conversationId },
            });
            if (!message) {
                res.status(404).json({ success: false, error: { message: 'Message not found' } });
                return;
            }
            if (mode === 'for_everyone') {
                if (message.isDeleted) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Message is already deleted' },
                    });
                    return;
                }
                const canDeleteForEveryone = message.senderId === userId;
                if (!canDeleteForEveryone) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Only the sender can delete this message for everyone' },
                    });
                    return;
                }
                // Delete all reactions associated with this message
                await db.messageReaction.deleteMany({
                    where: { messageId },
                });
                // Mark message as deleted without destroying the original text/attachments in the DB for audit trail
                const updated = await db.message.update({
                    where: { id: messageId },
                    data: {
                        isDeleted: true,
                        deletedAt: new Date(),
                    },
                    include: {
                        sender: {
                            select: { id: true, fullName: true, avatarUrl: true, role: true },
                        },
                        replyTo: {
                            select: {
                                id: true,
                                content: true,
                                attachmentUrl: true,
                                isDeleted: true,
                                sender: {
                                    select: { id: true, fullName: true, avatarUrl: true },
                                },
                            },
                        },
                        reactions: {
                            include: {
                                user: {
                                    select: { id: true, fullName: true, avatarUrl: true, role: true, department: true, jobTitle: true },
                                },
                            },
                        },
                    },
                });
                // Prepare client-facing sanitized message for regular chat
                const clientSanitized = {
                    ...updated,
                    content: 'This message was deleted',
                    attachmentUrl: null,
                    reactions: [],
                };
                // Broadcast to all participants in conversation
                socket_service_1.SocketService.broadcastToConversation(conversationId, 'message_deleted', {
                    conversationId,
                    messageId,
                    mode: 'for_everyone',
                    message: clientSanitized,
                });
                const members = await prisma_1.prisma.conversationMembership.findMany({
                    where: { conversationId, userId: { not: userId } },
                    select: { userId: true },
                });
                for (const m of members) {
                    socket_service_1.SocketService.notifyUser(m.userId, 'message_deleted', {
                        conversationId,
                        messageId,
                        mode: 'for_everyone',
                        message: clientSanitized,
                    });
                }
                res.json({
                    success: true,
                    data: { mode: 'for_everyone', message: clientSanitized },
                });
                return;
            }
            else {
                // Delete for me
                const existingDeleted = await db.messageDeletedForUser.findFirst({
                    where: { messageId, userId },
                });
                if (!existingDeleted) {
                    await db.messageDeletedForUser.create({
                        data: {
                            messageId,
                            userId,
                        },
                    });
                }
                // Notify this user's socket connections
                socket_service_1.SocketService.notifyUser(userId, 'message_deleted', {
                    conversationId,
                    messageId,
                    mode: 'for_me',
                });
                res.json({
                    success: true,
                    data: { mode: 'for_me', messageId },
                });
                return;
            }
        }
        catch (error) {
            next(error);
        }
    }
    // Toggle Pin/Unpin on a message
    static async togglePinMessage(req, res, next) {
        try {
            const conversationId = req.params.id;
            const messageId = req.params.messageId;
            const userId = req.user.userId;
            // Verify membership or admin
            const membership = await db.conversationMembership.findFirst({
                where: { conversationId, userId },
            });
            const isPrivileged = req.user.role === client_1.Role.ADMIN || Boolean(req.user.isSuperAdmin);
            if (!membership && !isPrivileged) {
                res.status(403).json({ success: false, error: { message: 'Access denied' } });
                return;
            }
            const message = await db.message.findFirst({
                where: { id: messageId, conversationId },
            });
            if (!message) {
                res.status(404).json({ success: false, error: { message: 'Message not found' } });
                return;
            }
            if (message.isDeleted) {
                res.status(400).json({ success: false, error: { message: 'Cannot pin a deleted message' } });
                return;
            }
            // If already pinned, strictly only the user who pinned it can unpin it
            if (message.isPinned) {
                const isPinner = message.pinnedById ? message.pinnedById === userId : isPrivileged;
                if (!isPinner) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Only the person who pinned this message can unpin it' },
                    });
                    return;
                }
            }
            const nextPinnedState = !message.isPinned;
            const updated = await db.message.update({
                where: { id: messageId },
                data: {
                    isPinned: nextPinnedState,
                    pinnedAt: nextPinnedState ? new Date() : null,
                    pinnedById: nextPinnedState ? userId : null,
                },
                include: {
                    sender: {
                        select: { id: true, fullName: true, avatarUrl: true, role: true },
                    },
                    reactions: {
                        include: {
                            user: { select: { id: true, fullName: true, avatarUrl: true } },
                        },
                    },
                    replyTo: {
                        include: {
                            sender: { select: { id: true, fullName: true, avatarUrl: true } },
                        },
                    },
                },
            });
            // Broadcast pin event to all participants
            socket_service_1.SocketService.broadcastToConversation(conversationId, 'message_pinned', {
                conversationId,
                messageId,
                isPinned: nextPinnedState,
                pinnedAt: updated.pinnedAt,
                pinnedById: updated.pinnedById,
                message: updated,
            });
            const members = await db.conversationMembership.findMany({
                where: { conversationId },
                select: { userId: true },
            });
            for (const m of members) {
                socket_service_1.SocketService.notifyUser(m.userId, 'message_pinned', {
                    conversationId,
                    messageId,
                    isPinned: nextPinnedState,
                    pinnedAt: updated.pinnedAt,
                    pinnedById: updated.pinnedById,
                    message: updated,
                });
            }
            // If message was pinned, deliver desktop notification and in-app alert to members
            if (nextPinnedState) {
                const snippet = (message.content || 'attachment').substring(0, 70);
                const notifTitle = `📌 ${req.user.fullName} pinned a message`;
                const notifMessage = `"${snippet}"`;
                for (const m of members) {
                    if (m.userId === userId)
                        continue;
                    socket_service_1.SocketService.notifyUser(m.userId, 'chat_notification', {
                        conversationId,
                        messageId,
                        senderId: userId,
                        senderName: req.user.fullName,
                        title: notifTitle,
                        snippet: notifMessage,
                        type: 'PIN',
                    });
                    await notification_service_1.NotificationService.create({
                        userId: m.userId,
                        actorId: userId,
                        title: notifTitle,
                        message: notifMessage,
                        type: client_1.NotificationType.CHAT_MESSAGE,
                        link: `/chat?c=${conversationId}`,
                        priority: 'NORMAL',
                        metadata: {
                            conversationId,
                            messageId,
                            senderId: userId,
                            action: 'pin',
                        },
                    }).catch((err) => console.warn('[PinMessage] Notification error:', err));
                }
            }
            res.json({
                success: true,
                data: {
                    message: updated,
                    isPinned: nextPinnedState,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Forward message to one or more conversations
    static async forwardMessages(req, res, next) {
        try {
            const sourceConversationId = req.params.id;
            const { messageId, targetConversationIds } = req.body;
            const userId = req.user.userId;
            const isPrivileged = req.user.role === client_1.Role.ADMIN || Boolean(req.user.isSuperAdmin);
            // Verify access to source conversation
            const sourceMembership = await db.conversationMembership.findFirst({
                where: { conversationId: sourceConversationId, userId },
            });
            if (!sourceMembership && !isPrivileged) {
                res.status(403).json({ success: false, error: { message: 'Access denied to source chat' } });
                return;
            }
            const sourceMessage = await db.message.findFirst({
                where: { id: messageId, conversationId: sourceConversationId },
            });
            if (!sourceMessage || sourceMessage.isDeleted) {
                res.status(404).json({ success: false, error: { message: 'Source message not found or deleted' } });
                return;
            }
            if (!Array.isArray(targetConversationIds) || targetConversationIds.length === 0) {
                res.status(400).json({ success: false, error: { message: 'Please select at least one chat to forward to' } });
                return;
            }
            const createdMessages = [];
            for (const targetId of targetConversationIds) {
                // Verify user is member of target conversation
                const targetMembership = await db.conversationMembership.findFirst({
                    where: { conversationId: targetId, userId },
                });
                if (!targetMembership && !isPrivileged) {
                    continue; // skip unauthorized targets
                }
                const newMsg = await db.message.create({
                    data: {
                        conversationId: targetId,
                        senderId: userId,
                        content: sourceMessage.content || '',
                        attachmentUrl: sourceMessage.attachmentUrl,
                        isForwarded: true,
                    },
                    include: {
                        sender: {
                            select: { id: true, fullName: true, avatarUrl: true, role: true },
                        },
                        reactions: {
                            include: {
                                user: { select: { id: true, fullName: true, avatarUrl: true } },
                            },
                        },
                    },
                });
                // Update conversation timestamp
                await db.conversation.update({
                    where: { id: targetId },
                    data: { updatedAt: new Date() },
                });
                // Broadcast to target conversation
                socket_service_1.SocketService.broadcastToConversation(targetId, 'new_message', newMsg);
                // Notify other members of target conversation
                const targetMembers = await db.conversationMembership.findMany({
                    where: { conversationId: targetId, userId: { not: userId } },
                    select: { userId: true },
                });
                for (const tm of targetMembers) {
                    const snippet = (sourceMessage.content || 'Forwarded an attachment').substring(0, 80);
                    const notifTitle = `↪️ Forwarded message from ${req.user.fullName}`;
                    const notifMessage = `"${snippet}"`;
                    socket_service_1.SocketService.notifyUser(tm.userId, 'new_message', newMsg);
                    socket_service_1.SocketService.notifyUser(tm.userId, 'chat_notification', {
                        conversationId: targetId,
                        messageId: newMsg.id,
                        senderId: userId,
                        senderName: req.user.fullName,
                        title: notifTitle,
                        snippet: notifMessage,
                        isForwarded: true,
                    });
                    await notification_service_1.NotificationService.create({
                        userId: tm.userId,
                        actorId: userId,
                        title: notifTitle,
                        message: notifMessage,
                        type: client_1.NotificationType.CHAT_MESSAGE,
                        link: `/chat?c=${targetId}`,
                        priority: 'NORMAL',
                        metadata: {
                            conversationId: targetId,
                            messageId: newMsg.id,
                            senderId: userId,
                            isForwarded: true,
                        },
                    }).catch((err) => console.warn('[ForwardMessage] Notification error:', err));
                }
                createdMessages.push(newMsg);
            }
            res.json({
                success: true,
                data: {
                    messages: createdMessages,
                    count: createdMessages.length,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Create a new group conversation
    static async createGroupConversation(req, res, next) {
        try {
            const isCallerSupervisor = req.user.role !== client_1.Role.ADMIN && !req.user.isSuperAdmin && Boolean(req.user.isSupervisor);
            if (req.user.role !== client_1.Role.ADMIN && !req.user.isSuperAdmin && !isCallerSupervisor) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only administrators or department supervisors can create group channels.' },
                });
                return;
            }
            if (isCallerSupervisor && !req.user.department?.trim()) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Your account must be assigned to a department to create a department group.' },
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
            if (uniqueMemberIds.length <= 2) {
                res.status(400).json({
                    success: false,
                    error: { message: 'A group chat must contain more than 2 users (select at least 2 colleagues).' },
                });
                return;
            }
            // Verify users exist and are active (and belong to supervisor's department if supervisor)
            const validUsers = await prisma_1.prisma.user.findMany({
                where: {
                    id: { in: uniqueMemberIds },
                    status: { not: 'SUSPENDED' },
                },
                select: { id: true, department: true, role: true },
            });
            if (isCallerSupervisor) {
                const supDept = req.user.department.trim().toLowerCase();
                const outsideDept = validUsers.filter((u) => u.id !== currentUserId &&
                    u.role !== client_1.Role.ADMIN &&
                    (u.department || '').trim().toLowerCase() !== supDept);
                if (outsideDept.length > 0) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Supervisors can only create group chats with Admin or users of their own department.' },
                    });
                    return;
                }
            }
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
            const supMap = await (0, ensureSupervisorSchema_1.getUserSupervisorMap)(validUserIds);
            const enrichedConversation = {
                ...conversation,
                memberships: conversation.memberships.map((m) => ({
                    ...m,
                    user: {
                        ...m.user,
                        isSupervisor: supMap.get(m.user.id) ?? false,
                    },
                })),
            };
            // Notify all other members about the new group conversation
            for (const uid of validUserIds) {
                if (uid !== currentUserId) {
                    socket_service_1.SocketService.notifyUser(uid, 'new_conversation', enrichedConversation);
                }
            }
            res.status(201).json({
                success: true,
                data: { conversation: enrichedConversation },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Add members to an existing group conversation
    static async addMembers(req, res, next) {
        try {
            const isCallerSupervisor = req.user.role !== client_1.Role.ADMIN && !req.user.isSuperAdmin && Boolean(req.user.isSupervisor);
            if (req.user.role !== client_1.Role.ADMIN && !req.user.isSuperAdmin && !isCallerSupervisor) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only administrators or department supervisors can add members to group channels.' },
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
                const addedUsers = await prisma_1.prisma.user.findMany({
                    where: { id: { in: newMemberIds } },
                    select: { id: true, fullName: true, department: true, role: true },
                });
                if (isCallerSupervisor) {
                    const supDept = (req.user.department || '').trim().toLowerCase();
                    const outsideDept = addedUsers.filter((u) => u.role !== client_1.Role.ADMIN && (u.department || '').trim().toLowerCase() !== supDept);
                    if (outsideDept.length > 0) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Supervisors can only add Admin or users from their own department.' },
                        });
                        return;
                    }
                }
                await prisma_1.prisma.conversationMembership.createMany({
                    data: newMemberIds.map((uid) => ({
                        conversationId: id,
                        userId: uid,
                    })),
                    skipDuplicates: true,
                });
                const addedNames = addedUsers.map((u) => u.fullName).join(', ');
                if (addedNames) {
                    const systemMsg = await prisma_1.prisma.message.create({
                        data: {
                            conversationId: id,
                            senderId: currentUserId,
                            content: `[SYSTEM] ${req.user.fullName} added ${addedNames} to the group`,
                        },
                        include: {
                            sender: { select: { id: true, fullName: true, avatarUrl: true } },
                        },
                    });
                    socket_service_1.SocketService.broadcastToConversation(id, 'new_message', systemMsg);
                }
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
            const systemMsg = await prisma_1.prisma.message.create({
                data: {
                    conversationId: id,
                    senderId: currentUserId,
                    content: `[SYSTEM] ${req.user.fullName} left the group`,
                },
                include: {
                    sender: { select: { id: true, fullName: true, avatarUrl: true } },
                },
            });
            socket_service_1.SocketService.broadcastToConversation(id, 'new_message', systemMsg);
            socket_service_1.SocketService.broadcastToConversation(id, 'members_updated', { conversationId: id });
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
    // Admin only: Secretly inspect direct chat history between two users in the workspace
    static async getUserAuditChat(req, res, next) {
        try {
            const admin = req.user;
            if (admin.role !== client_1.Role.ADMIN) {
                res.status(403).json({ success: false, error: { message: 'Access denied: Workspace Administrator only' } });
                return;
            }
            const user1Id = req.query.user1Id;
            const user2Id = req.query.user2Id;
            if (!user1Id || !user2Id) {
                res.status(400).json({ success: false, error: { message: 'Both user1Id and user2Id are required' } });
                return;
            }
            if (user1Id === user2Id) {
                res.status(400).json({ success: false, error: { message: 'User 1 and User 2 must be different users' } });
                return;
            }
            // Verify that both users belong to this admin's workspace
            const andConditions = [
                { id: { in: [user1Id, user2Id] } },
            ];
            if (!admin.isSuperAdmin) {
                andConditions.push({
                    OR: [
                        { adminId: admin.userId },
                        { id: admin.userId },
                    ],
                });
            }
            const allowedUsers = await prisma_1.prisma.user.findMany({
                where: {
                    AND: andConditions,
                },
                select: {
                    id: true,
                    fullName: true,
                    avatarUrl: true,
                    email: true,
                    department: true,
                    jobTitle: true,
                    role: true,
                    userCode: true,
                },
            });
            if (allowedUsers.length < 2) {
                res.status(404).json({ success: false, error: { message: 'One or both users could not be found in your workspace' } });
                return;
            }
            const user1 = allowedUsers.find((u) => u.id === user1Id);
            const user2 = allowedUsers.find((u) => u.id === user2Id);
            // Find the direct conversation between user1 and user2
            const conversation = await prisma_1.prisma.conversation.findFirst({
                where: {
                    type: client_1.ConversationType.DIRECT,
                    AND: [
                        { memberships: { some: { userId: user1Id } } },
                        { memberships: { some: { userId: user2Id } } },
                    ],
                },
                include: {
                    memberships: {
                        include: {
                            user: {
                                select: {
                                    id: true,
                                    fullName: true,
                                    avatarUrl: true,
                                    email: true,
                                    department: true,
                                    jobTitle: true,
                                    userCode: true,
                                },
                            },
                        },
                    },
                },
            });
            if (!conversation) {
                res.json({
                    success: true,
                    data: {
                        conversation: null,
                        user1,
                        user2,
                        messages: [],
                        totalMessages: 0,
                    },
                });
                return;
            }
            // Fetch all messages in ascending order
            // (WITHOUT modifying read receipts, seen status, or broadcasting any Socket events!)
            const messages = await db.message.findMany({
                where: {
                    conversationId: conversation.id,
                },
                include: {
                    sender: {
                        select: { id: true, fullName: true, avatarUrl: true, role: true, department: true, userCode: true },
                    },
                    replyTo: {
                        select: {
                            id: true,
                            content: true,
                            attachmentUrl: true,
                            isDeleted: true,
                            sender: {
                                select: { id: true, fullName: true, avatarUrl: true },
                            },
                        },
                    },
                    reactions: {
                        include: {
                            user: {
                                select: { id: true, fullName: true, avatarUrl: true },
                            },
                        },
                    },
                    deletedForUsers: {
                        include: {
                            user: {
                                select: { id: true, fullName: true, avatarUrl: true },
                            },
                        },
                    },
                },
                orderBy: { createdAt: 'asc' },
            });
            res.json({
                success: true,
                data: {
                    conversation: {
                        id: conversation.id,
                        createdAt: conversation.createdAt,
                        updatedAt: conversation.updatedAt,
                    },
                    user1,
                    user2,
                    messages,
                    totalMessages: messages.length,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.ConversationController = ConversationController;
