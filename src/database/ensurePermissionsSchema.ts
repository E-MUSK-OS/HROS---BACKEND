import { prisma } from './prisma';

export interface PermissionDefinition {
  key: string;
  label: string;
  description: string;
  category: string;
}

export const PERMISSION_CATALOG: readonly PermissionDefinition[] = [
  {
    key: 'approve_leaves',
    label: 'Approve & Reject Leaves',
    description: 'Approve or reject team leave requests and partial leave cancellations.',
    category: 'HR & Attendance',
  },
  {
    key: 'manage_salary',
    label: 'Manage Salary & Punching Sheet',
    description: 'Upload/remove biometric punching sheets and manage employee salary records.',
    category: 'Payroll & Salary',
  },
  {
    key: 'manage_holidays',
    label: 'Manage Calendar Holidays',
    description: 'Add, edit, and delete paid or unpaid holidays on the company calendar.',
    category: 'HR & Attendance',
  },
  {
    key: 'manage_team',
    label: 'Manage Team Members',
    description: 'View team directory and edit team member roles, departments, and salaries.',
    category: 'Workspace & Team',
  },
  {
    key: 'manage_invitations',
    label: 'Send & Manage Invitations',
    description: 'Send workspace invitations, upload bulk Excel invites, and manage pending tokens.',
    category: 'Workspace & Team',
  },
  {
    key: 'manage_departments',
    label: 'Manage Departments',
    description: 'Create, edit, and organize company departments.',
    category: 'Workspace & Team',
  },
  {
    key: 'manage_projects',
    label: 'Create & Manage Projects',
    description: 'Create new projects, update project details, and manage project team members.',
    category: 'Operations',
  },
  {
    key: 'assign_tasks',
    label: 'Assign & Manage Tasks',
    description: 'Create and assign tasks to team members across the workspace.',
    category: 'Operations',
  },
  {
    key: 'post_announcements',
    label: 'Post Company Announcements',
    description: 'Create and publish announcements for the company team.',
    category: 'Communications',
  },
  {
    key: 'create_group_chats',
    label: 'Create & Manage Group Chats',
    description: 'Create new team group channels and add members to group conversations.',
    category: 'Communications',
  },
  {
    key: 'view_user_chats',
    label: 'Audit & View User Chats',
    description: 'Inspect direct message conversations between workspace team members.',
    category: 'Communications',
  },
  {
    key: 'review_reports',
    label: 'Review & Approve Team Reports',
    description: 'Approve, reject, or request changes on submitted team task reports.',
    category: 'Operations',
  },
  {
    key: 'view_all_reports',
    label: 'View All Users Reports',
    description: 'View submitted task reports across all workspace team members and departments.',
    category: 'Operations',
  },
  {
    key: 'view_analytics',
    label: 'View Analytics & Reports',
    description: 'Access the team analytics dashboard and performance metrics.',
    category: 'Insights',
  },
] as const;

export const VALID_PERMISSION_KEYS = new Set(PERMISSION_CATALOG.map((p) => p.key));

let permissionsSchemaReady = false;

export async function ensurePermissionsSchema(): Promise<void> {
  if (permissionsSchemaReady) return;
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "permissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
  `);
  permissionsSchemaReady = true;
}

export async function getUserPermissionsMap(userIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (!userIds || userIds.length === 0) return map;
  await ensurePermissionsSchema();

  const rows = await prisma.$queryRawUnsafe<Array<{ id: string; permissions: string[] | null }>>(
    `SELECT "id", "permissions" FROM "User" WHERE "id" = ANY($1::text[])`,
    userIds
  );

  for (const r of rows) {
    const valid = Array.isArray(r.permissions)
      ? r.permissions.filter((p) => VALID_PERMISSION_KEYS.has(p))
      : [];
    map.set(r.id, valid);
  }
  return map;
}

export async function setUserPermissions(userId: string, permissions: string[]): Promise<string[]> {
  await ensurePermissionsSchema();
  const clean = Array.from(
    new Set(permissions.map((p) => String(p).trim()).filter((p) => VALID_PERMISSION_KEYS.has(p)))
  );
  await prisma.$executeRawUnsafe(
    `UPDATE "User" SET "permissions" = $1::text[], "updatedAt" = NOW() WHERE "id" = $2`,
    clean,
    userId
  );
  return clean;
}
