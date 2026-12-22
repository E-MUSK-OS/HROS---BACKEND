import { Request, Response, NextFunction } from 'express';
import { ensureTaskBoardSchema } from '../database/ensureTaskBoardSchema';
import { prisma } from '../database/prisma';
import { AuditService } from '../services/audit.service';
import { SocketService } from '../services/socket.service';
import { NotificationService } from '../services/notification.service';
import { ProjectStatus, ProjectRole, Role, TaskStatus, ConversationType, NotificationType } from '@prisma/client';

export class ProjectController {
  // List projects (Company Admin sees company projects; User sees projects where they are a member)
  static async listProjects(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const status = req.query.status as string | undefined;
      const rawSearch = req.query.search as string | undefined;
      const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim() : '';

      const andConditions: any[] = [];

      // Multi-tenant Company Isolation: all members of a company workspace can see all projects created in their workspace
      if (!user.isSuperAdmin) {
        if (user.role === Role.ADMIN) {
          andConditions.push({
            OR: [
              { creatorId: user.userId },
              { ownerId: user.userId },
              { creator: { adminId: user.userId } },
              { owner: { adminId: user.userId } },
            ],
          });
        } else if (user.adminId) {
          andConditions.push({
            OR: [
              { creatorId: user.adminId },
              { ownerId: user.adminId },
              { creator: { adminId: user.adminId } },
              { owner: { adminId: user.adminId } },
              { creatorId: user.userId },
              { ownerId: user.userId },
              { members: { some: { userId: user.userId } } },
              { tasks: { some: { assigneeId: user.userId } } },
            ],
          });
        } else {
          andConditions.push({
            OR: [
              { creatorId: user.userId },
              { ownerId: user.userId },
              { members: { some: { userId: user.userId } } },
              { tasks: { some: { assigneeId: user.userId } } },
            ],
          });
        }
      }

      if (status && status !== 'undefined' && Object.values(ProjectStatus).includes(status as ProjectStatus)) {
        andConditions.push({ status: status as ProjectStatus });
      }
      if (search) {
        andConditions.push({
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { description: { contains: search, mode: 'insensitive' } },
          ],
        });
      }

      const where: any = andConditions.length > 0 ? { AND: andConditions } : {};

      const projects = await prisma.project.findMany({
        where,
        include: {
          owner: {
            select: { id: true, fullName: true, email: true, avatarUrl: true },
          },
          members: {
            include: {
              user: {
                select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, jobTitle: true },
              },
            },
          },
          _count: {
            select: {
              tasks: true,
            },
          },
          tasks: {
            select: {
              assigneeId: true,
            },
          },
        },
        orderBy: { updatedAt: 'desc' },
      });

      // Calculate progress for each project based on completed tasks
      const projectsWithProgress = await Promise.all(
        projects.map(async (project) => {
          const totalTasks = project._count.tasks;
          const completedTasks = await prisma.task.count({
            where: {
              projectId: project.id,
              status: TaskStatus.COMPLETED,
            },
          });

          const progressPercentage = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

          const workingIds = new Set<string>();
          for (const m of project.members) {
            const isOwnerOrCreator = m.userId === project.creatorId || m.userId === project.ownerId || m.role === ProjectRole.OWNER;
            if (!isOwnerOrCreator) {
              workingIds.add(m.userId);
            }
          }
          for (const t of project.tasks) {
            if (t.assigneeId) {
              workingIds.add(t.assigneeId);
            }
          }

          return {
            ...project,
            completedTasksCount: completedTasks,
            progress: progressPercentage,
            assignedTeamCount: workingIds.size,
          };
        })
      );

      res.json({
        success: true,
        data: { projects: projectsWithProgress },
      });
    } catch (error) {
      next(error);
    }
  }

  // Get project by ID
  static async getProject(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const user = req.user!;

      const project = await prisma.project.findUnique({
        where: { id },
        include: {
          owner: {
            select: { id: true, fullName: true, email: true, avatarUrl: true, adminId: true },
          },
          creator: {
            select: { id: true, fullName: true, email: true, adminId: true },
          },
          members: {
            include: {
              user: {
                select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, jobTitle: true },
              },
            },
          },
          tasks: {
            include: {
              assignee: {
                select: { id: true, fullName: true, avatarUrl: true, jobTitle: true, department: true },
              },
            },
            orderBy: { createdAt: 'desc' },
          },
        },
      });

      if (!project) {
        res.status(404).json({
          success: false,
          error: { message: 'Project not found' },
        });
        return;
      }

      // Check authorization: SuperAdmin, or Company Admin/Member of this workspace
      if (!user.isSuperAdmin) {
        if (user.role === Role.ADMIN) {
          const isCompanyProject =
            project.creatorId === user.userId ||
            project.ownerId === user.userId ||
            project.creator?.adminId === user.userId ||
            project.owner?.adminId === user.userId;
          if (!isCompanyProject) {
            res.status(403).json({
              success: false,
              error: { message: 'Access denied. This project does not belong to your company.' },
            });
            return;
          }
        } else {
          const isSameCompany =
            Boolean(user.adminId) &&
            (project.creatorId === user.adminId ||
              project.ownerId === user.adminId ||
              project.creator?.adminId === user.adminId ||
              project.owner?.adminId === user.adminId);
          const isMember = project.members.some((m) => m.userId === user.userId);
          const hasAssignedTask = project.tasks.some((t) => t.assigneeId === user.userId);
          if (!isSameCompany && !isMember && !hasAssignedTask) {
            res.status(403).json({
              success: false,
              error: { message: 'Access denied. You do not have access to this project.' },
            });
            return;
          }
        }
      }

      await ensureTaskBoardSchema();
      const tbRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "id", "title", "priority"::text AS "priority", "status"::text AS "status", "dueAt", "assigneeId", "createdAt"
         FROM "TaskBoardTask"
         WHERE "projectId" = $1
         ORDER BY "createdAt" DESC`,
        project.id
      );

      let mappedTbTasks: any[] = [];
      if (tbRows.length > 0) {
        const tbIds = tbRows.map((r) => r.id);
        const tbItems = await prisma.$queryRawUnsafe<any[]>(
          `SELECT "taskId", "assigneeId" FROM "TaskBoardItem" WHERE "taskId" = ANY($1::text[])`,
          tbIds
        );
        const assigneeIds = Array.from(
          new Set([
            ...tbRows.map((r) => r.assigneeId),
            ...tbItems.map((it) => it.assigneeId),
          ].filter(Boolean))
        );
        const tbUsers = assigneeIds.length
          ? await prisma.user.findMany({
              where: { id: { in: assigneeIds } },
              select: { id: true, fullName: true },
            })
          : [];
        const tbUserMap = new Map(tbUsers.map((u) => [u.id, u]));
        const mapTbSt = (s: string): TaskStatus => {
          if (s === 'COMPLETED') return TaskStatus.COMPLETED;
          if (s === 'REVIEW') return TaskStatus.IN_REVIEW;
          if (s === 'IN_PROGRESS' || s === 'REASSIGNED') return TaskStatus.IN_PROGRESS;
          return TaskStatus.TODO;
        };

        mappedTbTasks = tbRows.map((tb) => {
          const itemsForTask = tbItems.filter((it) => it.taskId === tb.id);
          const names = Array.from(
            new Set(
              itemsForTask
                .map((it) => tbUserMap.get(it.assigneeId)?.fullName)
                .filter(Boolean)
            )
          );
          const primaryName = names.length > 0 ? names.join(', ') : tbUserMap.get(tb.assigneeId)?.fullName || 'Unassigned';
          return {
            id: tb.id,
            isTaskBoard: true,
            title: tb.title,
            priority: tb.priority,
            status: mapTbSt(tb.status),
            dueDate: tb.dueAt,
            createdAt: tb.createdAt,
            assigneeId: tb.assigneeId,
            assignee: { id: tb.assigneeId, fullName: primaryName },
          };
        });
      }

      const combinedTasks = [...project.tasks, ...mappedTbTasks].sort(
        (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
      const totalTasks = combinedTasks.length;
      const completedTasks = combinedTasks.filter((t: any) => t.status === TaskStatus.COMPLETED).length;
      const progress = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

      res.json({
        success: true,
        data: {
          project: {
            ...project,
            tasks: combinedTasks,
            progress,
            totalTasks,
            completedTasks,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Create project
  static async createProject(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { name, description, status, startDate, targetEndDate, ownerId, memberIds } = req.body;
      const operator = req.user!;
      const isCallerSupervisor = operator.role !== Role.ADMIN && !operator.isSuperAdmin && Boolean(operator.isSupervisor);
      const workspaceAdminId = operator.role === Role.ADMIN ? operator.userId : (operator.adminId || operator.userId);

      if (isCallerSupervisor && !operator.department?.trim()) {
        res.status(400).json({
          success: false,
          error: { message: 'Your account must be assigned to a department to create a department project.' },
        });
        return;
      }

      // Validate ownerId belongs to this admin's company if provided
      if (ownerId && !operator.isSuperAdmin) {
        const ownerUser = await prisma.user.findFirst({
          where: {
            id: ownerId,
            OR: [
              { adminId: workspaceAdminId },
              { id: workspaceAdminId },
            ],
          },
        });
        if (!ownerUser) {
          res.status(400).json({
            success: false,
            error: { message: 'Project owner must belong to your company.' },
          });
          return;
        }
      }

      const project = await prisma.project.create({
        data: {
          name: name.trim(),
          description: description?.trim() || null,
          status: status || ProjectStatus.PLANNING,
          startDate: startDate ? new Date(startDate) : null,
          targetEndDate: targetEndDate ? new Date(targetEndDate) : null,
          ownerId: ownerId || null,
          creatorId: operator.userId,
        },
      });

      // Create associated project group conversation
      await prisma.conversation.create({
        data: {
          type: ConversationType.PROJECT,
          projectId: project.id,
          title: `${project.name} Chat`,
        },
      });

      // Add members if specified (validate they belong to this company)
      // Do not auto-add the project creator/owner as a team member unless they are working on tasks
      let initialMemberIds: string[] = Array.from(new Set(memberIds || []));
      if (!operator.isSuperAdmin && initialMemberIds.length > 0) {
        const validMembers = await prisma.user.findMany({
          where: {
            id: { in: initialMemberIds },
            OR: [
              { adminId: workspaceAdminId },
              { id: workspaceAdminId },
            ],
            ...(isCallerSupervisor && operator.department
              ? { department: { equals: operator.department.trim(), mode: 'insensitive' } }
              : {}),
          },
          select: { id: true },
        });
        const validSet = new Set(validMembers.map((m) => m.id));
        if (isCallerSupervisor && initialMemberIds.some((id) => !validSet.has(id))) {
          res.status(403).json({
            success: false,
            error: { message: 'Supervisors can only assign members from their own department.' },
          });
          return;
        }
        initialMemberIds = initialMemberIds.filter((id) => validSet.has(id));
      }

      for (const mId of initialMemberIds) {
        await prisma.projectMembership.create({
          data: {
            projectId: project.id,
            userId: mId,
            role: mId === operator.userId ? ProjectRole.OWNER : ProjectRole.MEMBER,
          },
        });
        if (mId !== operator.userId) {
          await NotificationService.create({
            userId: mId,
            actorId: operator.userId,
            title: `📁 Added to Project: ${project.name}`,
            message: `${operator.fullName} added you to project "${project.name}".`,
            type: NotificationType.SYSTEM_ALERT,
            link: `/projects/${project.id}`,
            priority: 'HIGH',
            metadata: { projectId: project.id },
          }).catch(() => {});
        }
      }

      await AuditService.log({
        actorId: operator.userId,
        action: 'PROJECT_CREATED',
        entityType: 'PROJECT',
        entityId: project.id,
        metadata: { name: project.name },
        req,
      });

      const effectiveCompanyId = operator.isSuperAdmin ? null : (operator.role === 'ADMIN' ? operator.userId : (operator.adminId || null));
      SocketService.notifyCompany(effectiveCompanyId, 'project:created', project);

      res.status(201).json({
        success: true,
        data: { project },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Update project details
  static async updateProject(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const { name, description, status, startDate, targetEndDate, ownerId } = req.body;
      const operator = req.user!;

      const existing = await prisma.project.findUnique({ where: { id } });
      if (!existing) {
        res.status(404).json({ success: false, error: { message: 'Project not found' } });
        return;
      }

      // Multi-tenant authorization
      if (!operator.isSuperAdmin) {
        const isOwnerOrCreator = existing.creatorId === operator.userId || existing.ownerId === operator.userId;
        if (!isOwnerOrCreator) {
          res.status(403).json({
            success: false,
            error: { message: 'Access denied. You can only update projects within your authorized company.' },
          });
          return;
        }
      }

      const updated = await prisma.project.update({
        where: { id },
        data: {
          ...(name && { name: name.trim() }),
          description: description !== undefined ? description : undefined,
          status: status || undefined,
          startDate: startDate !== undefined ? (startDate ? new Date(startDate) : null) : undefined,
          targetEndDate: targetEndDate !== undefined ? (targetEndDate ? new Date(targetEndDate) : null) : undefined,
          ownerId: ownerId !== undefined ? ownerId : undefined,
        },
      });

      await AuditService.log({
        actorId: req.user!.userId,
        action: 'PROJECT_UPDATED',
        entityType: 'PROJECT',
        entityId: id,
        metadata: { name: updated.name, status: updated.status },
        req,
      });

      const effectiveCompanyId = operator.isSuperAdmin ? null : (operator.role === 'ADMIN' ? operator.userId : (operator.adminId || null));
      SocketService.notifyCompany(effectiveCompanyId, 'project:updated', updated);

      res.json({
        success: true,
        data: { project: updated },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Add or remove members from project
  static async updateProjectMembers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const { userIds } = req.body; // array of userIds to be members
      const operator = req.user!;

      const project = await prisma.project.findUnique({ where: { id } });
      if (!project) {
        res.status(404).json({ success: false, error: { message: 'Project not found' } });
        return;
      }

      // Multi-tenant verification
      if (!operator.isSuperAdmin) {
        if (project.creatorId !== operator.userId && project.ownerId !== operator.userId) {
          res.status(403).json({
            success: false,
            error: { message: 'Access denied. You can only modify projects within your authorized company.' },
          });
          return;
        }

        const isCallerSupervisor = operator.role !== Role.ADMIN && Boolean(operator.isSupervisor);
        const workspaceAdminId = operator.role === Role.ADMIN ? operator.userId : (operator.adminId || operator.userId);

        // Verify member IDs belong to this company (and department if Supervisor)
        const validMembers = await prisma.user.findMany({
          where: {
            id: { in: userIds },
            OR: [
              { adminId: workspaceAdminId },
              { id: workspaceAdminId },
            ],
            ...(isCallerSupervisor && operator.department
              ? { department: { equals: operator.department.trim(), mode: 'insensitive' } }
              : {}),
          },
          select: { id: true },
        });
        const validSet = new Set(validMembers.map((m) => m.id));
        const invalid = userIds.filter((uId: string) => !validSet.has(uId));
        if (invalid.length > 0) {
          res.status(400).json({
            success: false,
            error: {
              message: isCallerSupervisor
                ? 'Supervisors can only add team members from their own department.'
                : 'Cannot add team members that do not belong to your company.',
            },
          });
          return;
        }
      }

      const existingMemberships = await prisma.projectMembership.findMany({
        where: { projectId: id },
        select: { userId: true },
      });
      const existingMemberIds = new Set(existingMemberships.map((m) => m.userId));
      const uniqueIds = Array.from(new Set(userIds as string[]));

      // Sync members transactionally
      await prisma.$transaction(async (tx) => {
        // Remove existing memberships
        await tx.projectMembership.deleteMany({
          where: { projectId: id },
        });

        // Add new memberships
        for (const uId of uniqueIds) {
          await tx.projectMembership.create({
            data: {
              projectId: id,
              userId: uId,
              role: uId === project.creatorId ? ProjectRole.OWNER : ProjectRole.MEMBER,
            },
          });
        }
      });

      // Send live notification to newly added and removed project members
      const actor = req.user!;
      const uniqueSet = new Set(uniqueIds);
      for (const uId of uniqueIds) {
        if (!existingMemberIds.has(uId) && uId !== actor.userId) {
          await NotificationService.create({
            userId: uId,
            actorId: actor.userId,
            title: `📁 Added to Project: ${project.name}`,
            message: `${actor.fullName} added you to project "${project.name}".`,
            type: NotificationType.SYSTEM_ALERT,
            link: `/projects/${project.id}`,
            priority: 'HIGH',
            metadata: { projectId: project.id },
          }).catch(() => {});
        }
      }
      for (const oldId of existingMemberIds) {
        if (!uniqueSet.has(oldId) && oldId !== actor.userId) {
          await NotificationService.create({
            userId: oldId,
            actorId: actor.userId,
            title: `📁 Removed from Project: ${project.name}`,
            message: `${actor.fullName} removed you from project "${project.name}".`,
            type: NotificationType.SYSTEM_ALERT,
            link: `/projects`,
            priority: 'HIGH',
            metadata: { projectId: project.id },
          }).catch(() => {});
        }
      }

      await AuditService.log({
        actorId: req.user!.userId,
        action: 'PROJECT_MEMBERS_UPDATED',
        entityType: 'PROJECT',
        entityId: id,
        metadata: { memberCount: userIds.length },
        req,
      });

      res.json({
        success: true,
        data: { message: 'Project members updated successfully.' },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Delete project
  static async deleteProject(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const operator = req.user!;

      const project = await prisma.project.findUnique({ where: { id } });
      if (!project) {
        res.status(404).json({ success: false, error: { message: 'Project not found' } });
        return;
      }

      if (!operator.isSuperAdmin) {
        if (project.creatorId !== operator.userId && project.ownerId !== operator.userId) {
          res.status(403).json({
            success: false,
            error: { message: 'Access denied. You can only delete projects belonging to your company.' },
          });
          return;
        }
      }

      await prisma.project.delete({ where: { id } });

      await AuditService.log({
        actorId: operator.userId,
        action: 'PROJECT_DELETED',
        entityType: 'PROJECT',
        entityId: id,
        metadata: { name: project.name },
        req,
      });

      const effectiveCompanyId = operator.isSuperAdmin ? null : (operator.role === 'ADMIN' ? operator.userId : (operator.adminId || null));
      SocketService.notifyCompany(effectiveCompanyId, 'project:deleted', { id, name: project.name });

      res.json({
        success: true,
        data: { message: `Project "${project.name}" has been successfully deleted.` },
      });
    } catch (error) {
      next(error);
    }
  }
}
