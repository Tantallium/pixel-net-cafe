import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import SQLite from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';
import type { WorkerBudgets } from '@pixel-net-cafe/shared';
import { initialize } from './initialize.js';

export * from './schema.js';
export { SQLite };
export { eq, and, or, ne, desc, asc, lt, gt, lte, inArray, sql, getTableColumns } from 'drizzle-orm';

export interface CafeDatabase {
  orm: BetterSQLite3Database<typeof schema>;
  sqlite: SQLite.Database;
  close(): void;
}

export function openDatabase(path: string, budgets?: WorkerBudgets): CafeDatabase {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const sqlite = new SQLite(path);
  try {
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
    sqlite.transaction(() => initialize(sqlite, budgets)).immediate();
    return { sqlite, orm: drizzle(sqlite, { schema }), close: () => sqlite.close() };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}
