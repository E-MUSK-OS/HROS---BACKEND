import { prisma } from './prisma';

let calendarSchemaReady = false;

export async function ensureCalendarSchema(): Promise<void> {
  if (calendarSchemaReady) return;
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "CalendarEvent" ADD COLUMN IF NOT EXISTS "hasTime" BOOLEAN NOT NULL DEFAULT TRUE;
  `);
  calendarSchemaReady = true;
}
