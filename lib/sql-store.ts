// Cached SQLite statement helper with Zod boundary parsing.
// Preserves prepared-statement caching (BOT-75) without altering SQL strings or schema migrations.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export type Db = ReturnType<BbPluginApi["storage"]["database"]>;
export type PreparedStatement = {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
};

/** SQLite stores booleans as 0/1 integers. */
export const sqlBool = z.number().transform((value) => value === 1);

export function createStatementCache(db: Db) {
  const statements = new Map<string, PreparedStatement>();
  const prepare = (sql: string): PreparedStatement => {
    let cached = statements.get(sql);
    if (!cached) {
      cached = db.prepare<unknown[], unknown>(sql);
      statements.set(sql, cached);
    }
    return cached;
  };
  return {
    prepare,
    get<T>(sql: string, schema: z.ZodType<T>, ...params: unknown[]): T | undefined {
      const row: unknown = prepare(sql).get(...params);
      return row === undefined ? undefined : schema.parse(row);
    },
    all<T>(sql: string, schema: z.ZodType<T>, ...params: unknown[]): T[] {
      const rows: unknown[] = prepare(sql).all(...params);
      return rows.map((row) => schema.parse(row));
    },
    run(sql: string, ...params: unknown[]) {
      return prepare(sql).run(...params);
    },
  };
}

export function readRow<T>(statement: PreparedStatement, schema: z.ZodType<T>, ...params: unknown[]): T | undefined {
  const row: unknown = statement.get(...params);
  return row === undefined ? undefined : schema.parse(row);
}

export function readRows<T>(statement: PreparedStatement, schema: z.ZodType<T>, ...params: unknown[]): T[] {
  const rows: unknown[] = statement.all(...params);
  return rows.map((row) => schema.parse(row));
}
