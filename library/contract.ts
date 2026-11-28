import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const id = z.string().min(1);

/** A thread that holds at least one file. */
export const libraryThreadSchema = z.object({
  id,
  title: z.string(),
  projectId: id.nullable(),
  /** Which bot owns the thread, from the bots plugin's store. Null when the bots plugin is absent or the thread is unassigned. */
  botId: id.nullable(),
  /** The machine that holds the thread's files; empty only when the machine is unknown. */
  hostId: z.string(),
  archived: z.boolean(),
  updatedAt: z.number(),
  fileCount: z.number(),
}).strict();
export type LibraryThread = z.infer<typeof libraryThreadSchema>;

export const libraryFileSchema = z.object({
  id,
  threadId: id,
  /** Path relative to the thread's storage root. */
  path: z.string(),
  name: z.string(),
  /** Bytes, or null while the details have not been read. */
  size: z.number().nullable(),
  /** Last modified, ms since epoch, or null while unread. */
  modifiedAt: z.number().nullable(),
  mimeType: z.string().nullable(),
}).strict();
export type LibraryFile = z.infer<typeof libraryFileSchema>;

export const libraryProjectSchema = z.object({ id, name: z.string() }).strict();
export type LibraryProject = z.infer<typeof libraryProjectSchema>;

export const libraryBotSchema = z.object({
  id,
  name: z.string(),
  role: z.string(),
  color: z.string(),
}).strict();
export type LibraryBot = z.infer<typeof libraryBotSchema>;

export const libraryHostSchema = z.object({ id, name: z.string(), connected: z.boolean() }).strict();
export type LibraryHost = z.infer<typeof libraryHostSchema>;

export const libraryIndexSchema = z.object({
  files: z.array(libraryFileSchema),
  threads: z.array(libraryThreadSchema),
  projects: z.array(libraryProjectSchema),
  bots: z.array(libraryBotSchema),
  hosts: z.array(libraryHostSchema),
  /** True while a scan is running; the page keeps polling. */
  scanning: z.boolean(),
  /** Files whose size and date are still being read. */
  pendingDetails: z.number(),
  scannedAt: z.number().nullable(),
  /** Machines or threads that were skipped, one human sentence each. */
  warnings: z.array(z.string()),
}).strict();
export type LibraryIndex = z.infer<typeof libraryIndexSchema>;

export const rpcContract = defineRpcContract({
  library_index: { input: z.object({ refresh: z.boolean().optional() }).strict(), output: libraryIndexSchema },
  /** A temporary URL base for one thread's storage, so images can render as thumbnails. */
  library_preview: {
    input: z.object({ threadId: id }).strict(),
    output: z.object({ baseUrl: z.string().nullable() }).strict(),
  },
  /** The absolute path of a stored file on its machine, for Copy path. */
  library_path: {
    input: z.object({ threadId: id, path: z.string().min(1) }).strict(),
    output: z.object({ path: z.string(), hostId: id }).strict(),
  },
});
