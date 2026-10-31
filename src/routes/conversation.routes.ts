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
  })
  .refine(
    (data) => (data.content && data.content.trim().length > 0) || Boolean(data.attachmentUrl),
    {
      message: 'Message content or an attachment is required',
    }
  );

router.use(requireAuth);

router.get('/', ConversationController.listConversations);
router.post('/direct', validateRequest({ body: directMessageSchema }), ConversationController.getOrCreateDirectConversation);
router.post('/group', validateRequest({ body: groupMessageSchema }), ConversationController.createGroupConversation);
router.get('/:id/messages', ConversationController.getMessages);
router.post('/:id/messages', validateRequest({ body: sendMessageSchema }), ConversationController.sendMessage);
router.post('/:id/read', ConversationController.markAsRead);
router.post('/:id/members', validateRequest({ body: addMembersSchema }), ConversationController.addMembers);
router.post('/:id/leave', ConversationController.leaveConversation);

export default router;
