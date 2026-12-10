import { prisma } from './prisma';

let supervisorSchemaReady = false;

/**
 * Ensures isSupervisor columns exist on User and Invitation tables at runtime
 * so auth, invitations, and department supervisor queries never fail if
 * prisma db push / generate hasn't been run yet.
 */
export async function ensureSupervisorSchema(): Promise<void> {
  if (supervisorSchemaReady) return;

  await prisma.$executeRawUnsafe(`
    ALTER TABLE "User"
    ADD COLUMN IF NOT EXISTS "isSupervisor" BOOLEAN NOT NULL DEFAULT false;
  `);

  await prisma.$executeRawUnsafe(`
    ALTER TABLE "Invitation"
    ADD COLUMN IF NOT EXISTS "isSupervisor" BOOLEAN NOT NULL DEFAULT false;
  `);

  supervisorSchemaReady = true;
}

export async function getUserSupervisorMap(userIds: string[]): Promise<Map<string, boolean>> {
  const map = new Map<string, boolean>();
  if (!userIds.length) return map;
  await ensureSupervisorSchema();
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string; isSupervisor: boolean }>>(
    `SELECT "id", COALESCE("isSupervisor", false) AS "isSupervisor" FROM "User" WHERE "id" = ANY($1::text[])`,
    userIds
  );
  for (const r of rows) {
    map.set(r.id, Boolean(r.isSupervisor));
  }
  return map;
}

export async function getInvitationSupervisorMap(invitationIds: string[]): Promise<Map<string, boolean>> {
  const map = new Map<string, boolean>();
  if (!invitationIds.length) return map;
  await ensureSupervisorSchema();
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string; isSupervisor: boolean }>>(
    `SELECT "id", COALESCE("isSupervisor", false) AS "isSupervisor" FROM "Invitation" WHERE "id" = ANY($1::text[])`,
    invitationIds
  );
  for (const r of rows) {
    map.set(r.id, Boolean(r.isSupervisor));
  }
  return map;
}

export async function getDepartmentSupervisor(
  companyAdminId: string,
  department: string
): Promise<{ id: string; fullName: string; userCode: string | null; email: string; jobTitle: string | null } | null> {
  await ensureSupervisorSchema();
  const rows = await prisma.$queryRawUnsafe<
    Array<{ id: string; fullName: string; userCode: string | null; email: string; jobTitle: string | null }>
  >(
    `SELECT "id", "fullName", "userCode", "email", "jobTitle"
     FROM "User"
     WHERE "adminId" = $1
       AND LOWER("department") = LOWER($2)
       AND "isSupervisor" = true
       AND "isDeleted" = false
       AND "status" = 'ACTIVE'
     LIMIT 1`,
    companyAdminId,
    department
  );
  return rows[0] || null;
}

export async function setUserSupervisor(userId: string, isSupervisor: boolean): Promise<void> {
  await ensureSupervisorSchema();
  await prisma.$executeRawUnsafe(
    `UPDATE "User" SET "isSupervisor" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
    isSupervisor,
    userId
  );
}

export async function setInvitationSupervisor(invitationId: string, isSupervisor: boolean): Promise<void> {
  await ensureSupervisorSchema();
  await prisma.$executeRawUnsafe(
    `UPDATE "Invitation" SET "isSupervisor" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
    isSupervisor,
    invitationId
  );
}
