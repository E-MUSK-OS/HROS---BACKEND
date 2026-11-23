import { Router } from 'express';
import { ConversationController } from '../controllers/conversation.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const directMessageSchema = z.object({
  targetUserId: z.string().min(1),
});

const groupMessageSchema = z.object({
  title: z.string().min(2, 'Group title must be at least 2 characters'),
  memberIds: z.array(z.string()).min(1, 'Please select at least one team member'),
});

const addMembersSchema = z.object({
  userIds: z.array(z.string()).min(1, 'Please select at least one user'),
});

const sendMessageSchema = z
  .object({
    content: z.string().optional().default(''),
    attachmentUrl: z.string().optional().nullable(),
    replyToId: z.string().optional().nullable(),
  })
  .refine(
    (data) => (data.content && data.content.trim().length > 0) || Boolean(data.attachmentUrl),
    {
      message: 'Message content or an attachment is required',
    }
  );

const reactMessageSchema = z.object({
  emoji: z.string().min(1, 'Emoji is required').max(16),
});

const editMessageSchema = z.object({
  content: z.string().min(1, 'Message content cannot be empty'),
});

const deleteMessageSchema = z.object({
  mode: z.enum(['for_me', 'for_everyone']).optional(),
});

const forwardMessageSchema = z.object({
  messageId: z.string().min(1, 'Source message ID is required'),
  targetConversationIds: z.array(z.string().min(1)).min(1, 'Please select at least one chat to forward to'),
});

router.use(requireAuth);

router.get('/', ConversationController.listConversations);
router.get('/admin/audit-chat', ConversationController.getUserAuditChat);
router.post('/direct', validateRequest({ body: directMessageSchema }), ConversationController.getOrCreateDirectConversation);
router.post('/group', validateRequest({ body: groupMessageSchema }), ConversationController.createGroupConversation);
router.get('/:id/messages', ConversationController.getMessages);
router.get('/:id/media', ConversationController.getConversationMedia);
router.post('/:id/messages', validateRequest({ body: sendMessageSchema }), ConversationController.sendMessage);
router.post('/:id/messages/forward', validateRequest({ body: forwardMessageSchema }), ConversationController.forwardMessages);
router.patch('/:id/messages/:messageId/pin', ConversationController.togglePinMessage);
router.post('/:id/messages/:messageId/reactions', validateRequest({ body: reactMessageSchema }), ConversationController.reactToMessage);
router.patch('/:id/messages/:messageId', validateRequest({ body: editMessageSchema }), ConversationController.editMessage);
router.delete('/:id/messages/:messageId', validateRequest({ body: deleteMessageSchema }), ConversationController.deleteMessage);
router.post('/:id/read', ConversationController.markAsRead);
router.post('/:id/members', validateRequest({ body: addMembersSchema }), ConversationController.addMembers);
router.post('/:id/leave', ConversationController.leaveConversation);

export default router;
