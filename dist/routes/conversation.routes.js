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
})
    .refine((data) => (data.content && data.content.trim().length > 0) || Boolean(data.attachmentUrl), {
    message: 'Message content or an attachment is required',
});
router.use(auth_middleware_1.requireAuth);
router.get('/', conversation_controller_1.ConversationController.listConversations);
router.post('/direct', (0, validation_middleware_1.validateRequest)({ body: directMessageSchema }), conversation_controller_1.ConversationController.getOrCreateDirectConversation);
router.post('/group', (0, validation_middleware_1.validateRequest)({ body: groupMessageSchema }), conversation_controller_1.ConversationController.createGroupConversation);
router.get('/:id/messages', conversation_controller_1.ConversationController.getMessages);
router.post('/:id/messages', (0, validation_middleware_1.validateRequest)({ body: sendMessageSchema }), conversation_controller_1.ConversationController.sendMessage);
router.post('/:id/read', conversation_controller_1.ConversationController.markAsRead);
router.post('/:id/members', (0, validation_middleware_1.validateRequest)({ body: addMembersSchema }), conversation_controller_1.ConversationController.addMembers);
router.post('/:id/leave', conversation_controller_1.ConversationController.leaveConversation);
exports.default = router;
