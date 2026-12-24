/** The throwaway database for __tests__/database.test.ts. Import helpers/env first. */
import { Prisma, PrismaClient } from "@prisma/client";

/**
 * The suite empties every table, so it only accepts a database on this machine
 * whose name says it is for tests. Throws for anything else.
 */
export function assertThrowawayDatabase(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("TEST_DATABASE_URL is not a valid URL");
  }
  const refuse = (why: string) => {
    throw new Error(`TEST_DATABASE_URL refused: ${why}`);
  };
  if (parsed.protocol !== "mysql:") refuse("not a mysql:// URL");
  if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") refuse("the host must be localhost or 127.0.0.1");
  if (!/^\/[A-Za-z0-9_-]*test[A-Za-z0-9_-]*$/i.test(parsed.pathname)) refuse('the database name must contain "test"');
}

export function connectTestDatabase(url: string): PrismaClient {
  assertThrowawayDatabase(url);
  return new PrismaClient({ datasources: { db: { url } } });
}

/** Empties every table. */
export async function emptyDatabase(prisma: PrismaClient): Promise<void> {
  const tables = Prisma.dmmf.datamodel.models.map((m) => m.dbName ?? m.name);
  await prisma.$transaction(
    [
      prisma.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 0"),
      ...tables.map((t) => prisma.$executeRawUnsafe(`DELETE FROM \`${t}\``)),
      prisma.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 1"),
    ],
    {}
  );
}
