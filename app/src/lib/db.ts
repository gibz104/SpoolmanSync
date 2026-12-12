import { PrismaClient } from '@/generated/prisma/client';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { processGlobal } from '@/lib/process-global';

function createPrismaClient() {
  const dbPath = process.env.DATABASE_URL?.replace('file:', '') || './prisma/dev.db';
  const adapter = new PrismaBetterSqlite3({ url: dbPath });
  return new PrismaClient({ adapter });
}

export const prisma = processGlobal('prisma', createPrismaClient);

export default prisma;
