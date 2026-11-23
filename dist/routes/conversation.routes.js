"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const conversation_controller_1 = require("../controllers/conversation.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const directMessageSchema = zod_1.z.object({
    targetUserId: zod_1.z.string().min(1),
});
const groupMessageSchema = zod_1.z.object({
    title: zod_1.z.string().min(2, 'Group title must be at least 2 characters'),
    memberIds: zod_1.z.array(zod_1.z.string()).min(1, 'Please select at least one team member'),
});
const addMembersSchema = zod_1.z.object({
    userIds: zod_1.z.array(zod_1.z.string()).min(1, 'Please select at least one user'),
});
const sendMessageSchema = zod_1.z
    .object({
    content: zod_1.z.string().optional().default(''),
    attachmentUrl: zod_1.z.string().optional().nullable(),
    replyToId: zod_1.z.string().optional().nullable(),
})
    .refine((data) => (data.content && data.content.trim().length > 0) || Boolean(data.attachmentUrl), {
    message: 'Message content or an attachment is required',
});
const reactMessageSchema = zod_1.z.object({
    emoji: zod_1.z.string().min(1, 'Emoji is required').max(16),
});
const editMessageSchema = zod_1.z.object({
    content: zod_1.z.string().min(1, 'Message content cannot be empty'),
});
const deleteMessageSchema = zod_1.z.object({
    mode: zod_1.z.enum(['for_me', 'for_everyone']).optional(),
});
const forwardMessageSchema = zod_1.z.object({
    messageId: zod_1.z.string().min(1, 'Source message ID is required'),
    targetConversationIds: zod_1.z.array(zod_1.z.string().min(1)).min(1, 'Please select at least one chat to forward to'),
});
router.use(auth_middleware_1.requireAuth);
router.get('/', conversation_controller_1.ConversationController.listConversations);
router.get('/admin/audit-chat', conversation_controller_1.ConversationController.getUserAuditChat);
router.post('/direct', (0, validation_middleware_1.validateRequest)({ body: directMessageSchema }), conversation_controller_1.ConversationController.getOrCreateDirectConversation);
router.post('/group', (0, validation_middleware_1.validateRequest)({ body: groupMessageSchema }), conversation_controller_1.ConversationController.createGroupConversation);
router.get('/:id/messages', conversation_controller_1.ConversationController.getMessages);
router.get('/:id/media', conversation_controller_1.ConversationController.getConversationMedia);
router.post('/:id/messages', (0, validation_middleware_1.validateRequest)({ body: sendMessageSchema }), conversation_controller_1.ConversationController.sendMessage);
router.post('/:id/messages/forward', (0, validation_middleware_1.validateRequest)({ body: forwardMessageSchema }), conversation_controller_1.ConversationController.forwardMessages);
router.patch('/:id/messages/:messageId/pin', conversation_controller_1.ConversationController.togglePinMessage);
router.post('/:id/messages/:messageId/reactions', (0, validation_middleware_1.validateRequest)({ body: reactMessageSchema }), conversation_controller_1.ConversationController.reactToMessage);
router.patch('/:id/messages/:messageId', (0, validation_middleware_1.validateRequest)({ body: editMessageSchema }), conversation_controller_1.ConversationController.editMessage);
router.delete('/:id/messages/:messageId', (0, validation_middleware_1.validateRequest)({ body: deleteMessageSchema }), conversation_controller_1.ConversationController.deleteMessage);
router.post('/:id/read', conversation_controller_1.ConversationController.markAsRead);
router.post('/:id/members', (0, validation_middleware_1.validateRequest)({ body: addMembersSchema }), conversation_controller_1.ConversationController.addMembers);
router.post('/:id/leave', conversation_controller_1.ConversationController.leaveConversation);
exports.default = router;
