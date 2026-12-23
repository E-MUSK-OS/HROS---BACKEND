import { PrismaClient } from '@prisma/client';
import { config } from '../config';

// Global PrismaClient singleton for Node.js
declare global {
  // eslint-disable-next-line no-var
  var prisma: PrismaClient | undefined;
}

export const prisma =
  global.prisma ||
  new PrismaClient({
    log:
      config.env === 'development'
        ? [{ emit: 'event', level: 'query' }, 'warn', 'error']
        : [{ emit: 'event', level: 'query' }, 'error'],
  });

if (!(global as any).__prismaPerfAttached) {
  (global as any).__prismaPerfAttached = true;
  (prisma as any).$on('query', (e: any) => {
    if (Number(e.duration) >= 80) {
      const compactQuery = String(e.query || '').replace(/\s+/g, ' ').slice(0, 140);
      console.log(`[PERF][DB] duration=${e.duration}ms query="${compactQuery}"`);
    }
  });
}

global.prisma = prisma;

export async function checkDatabaseConnection(): Promise<{ ok: boolean; error?: string }> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err.message || 'Database connection failed' };
  }
}
