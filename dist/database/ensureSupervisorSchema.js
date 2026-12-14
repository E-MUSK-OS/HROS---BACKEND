"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ensureSupervisorSchema = ensureSupervisorSchema;
exports.getUserSupervisorMap = getUserSupervisorMap;
exports.getInvitationSupervisorMap = getInvitationSupervisorMap;
exports.getDepartmentSupervisor = getDepartmentSupervisor;
exports.setUserSupervisor = setUserSupervisor;
exports.setInvitationSupervisor = setInvitationSupervisor;
const prisma_1 = require("./prisma");
let supervisorSchemaReady = false;
/**
 * Ensures isSupervisor columns exist on User and Invitation tables at runtime
 * so auth, invitations, and department supervisor queries never fail if
 * prisma db push / generate hasn't been run yet.
 */
async function ensureSupervisorSchema() {
    if (supervisorSchemaReady)
        return;
    await prisma_1.prisma.$executeRawUnsafe(`
    ALTER TABLE "User"
    ADD COLUMN IF NOT EXISTS "isSupervisor" BOOLEAN NOT NULL DEFAULT false;
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    ALTER TABLE "Invitation"
    ADD COLUMN IF NOT EXISTS "isSupervisor" BOOLEAN NOT NULL DEFAULT false;
  `);
    supervisorSchemaReady = true;
}
async function getUserSupervisorMap(userIds) {
    const map = new Map();
    if (!userIds.length)
        return map;
    await ensureSupervisorSchema();
    const rows = await prisma_1.prisma.$queryRawUnsafe(`SELECT "id", COALESCE("isSupervisor", false) AS "isSupervisor" FROM "User" WHERE "id" = ANY($1::text[])`, userIds);
    for (const r of rows) {
        map.set(r.id, Boolean(r.isSupervisor));
    }
    return map;
}
async function getInvitationSupervisorMap(invitationIds) {
    const map = new Map();
    if (!invitationIds.length)
        return map;
    await ensureSupervisorSchema();
    const rows = await prisma_1.prisma.$queryRawUnsafe(`SELECT "id", COALESCE("isSupervisor", false) AS "isSupervisor" FROM "Invitation" WHERE "id" = ANY($1::text[])`, invitationIds);
    for (const r of rows) {
        map.set(r.id, Boolean(r.isSupervisor));
    }
    return map;
}
async function getDepartmentSupervisor(companyAdminId, department) {
    await ensureSupervisorSchema();
    const rows = await prisma_1.prisma.$queryRawUnsafe(`SELECT "id", "fullName", "userCode", "email", "jobTitle"
     FROM "User"
     WHERE "adminId" = $1
       AND LOWER("department") = LOWER($2)
       AND "isSupervisor" = true
       AND "isDeleted" = false
       AND "status" = 'ACTIVE'
     LIMIT 1`, companyAdminId, department);
    return rows[0] || null;
}
async function setUserSupervisor(userId, isSupervisor) {
    await ensureSupervisorSchema();
    await prisma_1.prisma.$executeRawUnsafe(`UPDATE "User" SET "isSupervisor" = $1, "updatedAt" = NOW() WHERE "id" = $2`, isSupervisor, userId);
}
async function setInvitationSupervisor(invitationId, isSupervisor) {
    await ensureSupervisorSchema();
    await prisma_1.prisma.$executeRawUnsafe(`UPDATE "Invitation" SET "isSupervisor" = $1, "updatedAt" = NOW() WHERE "id" = $2`, isSupervisor, invitationId);
}
