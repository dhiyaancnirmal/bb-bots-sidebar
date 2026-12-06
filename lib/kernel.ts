// Primitives every server module shares. Each existed in several copies before; keep one here.
import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export type Db = ReturnType<BbPluginApi["storage"]["database"]>;
export type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type ListQuery = NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["list"]>[0]>;

/** Every thread a query lists, 100 a page; a query's signal is checked before each page. */
export async function allThreads(bb: BbPluginApi, query: Omit<ListQuery, "offset" | "limit">): Promise<SdkThread[]> {
  const threads: SdkThread[] = [];
  for (let offset = 0; ; offset += 100) {
    query.signal?.throwIfAborted();
    const page = await bb.sdk.threads.list({ ...query, offset, limit: 100 });
    threads.push(...page);
    if (page.length < 100) return threads;
  }
}

export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** SHA-256 hex of a string's UTF-8 bytes: every content hash the plugin stores or compares. */
export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The first value that is a non-empty string, or null. */
export const firstText = (...values: (string | null | undefined)[]): string | null =>
  values.find((value) => value !== undefined && value !== null && value !== "") ?? null;

export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const httpStatus = z.object({ status: z.number() });
/** BB answers a thread that no longer exists with HTTP 404 ("HTTP 404: Thread not found"). */
export const isNotFound = (error: unknown): boolean =>
  httpStatus.safeParse(error).data?.status === 404 || (error instanceof Error && /^HTTP 404\b/.test(error.message));

const errnoCode = z.object({ code: z.string() });
/** A Node system error's code (`ENOENT`, `EEXIST`, ...), or null for anything else. */
export const errorCode = (error: unknown): string | null => errnoCode.safeParse(error).data?.code ?? null;

/**
 * Runs operations with the same key one after another, in call order. A failure does not block the
 * next operation; it still rejects for its own caller.
 */
export function keyedSerial() {
  const tails = new Map<string, Promise<unknown>>();
  return function serial<T>(key: string, operation: () => T | PromiseLike<T>): Promise<T> {
    const run = (tails.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
    tails.set(key, run);
    void run.finally(() => { if (tails.get(key) === run) tails.delete(key); }).catch(() => undefined);
    return run;
  };
}

/**
 * Typed access to the plugin database. Rows are parsed at the boundary, so a column that drifts from
 * its schema fails loudly here instead of flowing on as a wrong type.
 */
export function sql(db: Db) {
  return {
    one<T>(schema: z.ZodType<T>, query: string, ...params: unknown[]): T | null {
      const row: unknown = db.prepare(query).get(...params);
      return row === undefined ? null : schema.parse(row);
    },
    all<T>(schema: z.ZodType<T>, query: string, ...params: unknown[]): T[] {
      return z.array(schema).parse(db.prepare(query).all(...params));
    },
    exists(query: string, ...params: unknown[]): boolean {
      return db.prepare(query).get(...params) !== undefined;
    },
    run(query: string, ...params: unknown[]): number {
      return db.prepare(query).run(...params).changes;
    },
    transaction<T>(work: () => T): T {
      return db.transaction(work).immediate();
    },
  };
}
export type Sql = ReturnType<typeof sql>;

/** SQLite stores booleans as 0/1. */
export const sqlBool = z.number().transform((value) => value !== 0);
/** A JSON text column, parsed with its own schema. */
export const jsonText = <T>(schema: z.ZodType<T>) => z.string().transform((text, ctx): T => {
  const parsed = schema.safeParse(safeJson(text));
  if (parsed.success) return parsed.data;
  ctx.addIssue({ code: "custom", message: "Stored JSON does not match its schema" });
  return z.NEVER;
});

/** JSON.parse that yields `undefined` for malformed text instead of throwing. */
export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
