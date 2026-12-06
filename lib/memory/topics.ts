// Ported from OpenMausBot, server/memory-topics.ts at commit 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3
// (https://github.com/milind-soni/OpenMausBot). Copyright 2026 Milind Soni and OpenMausBot contributors.
// Licensed under the Apache License, Version 2.0. Modified: topicWords and its CJK helper are dropped (only recall,
// a later ticket, uses them); merging into an existing topic is dropped (a topic's header is written only when
// memory_update creates it).
//
// A memory/<topic>.md may begin with YAML frontmatter: `title`, `description`, `aliases`.
import { closeSync, openSync, readSync } from "node:fs";
import { z } from "zod";

import { safeJson } from "../kernel";

const HEAD_BYTES = 2_048;
export const TOPIC_INDEX_MAX_TOPICS = 40;
export const TOPIC_INDEX_MAX_CHARS = 2_000;

export type TopicHeader = { title?: string; description?: string; aliases: string[] };

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    // Hand-written YAML frontmatter may contain unescaped backslashes or quotes.
    const parsed = z.string().safeParse(safeJson(v));
    return parsed.success ? parsed.data.trim() : v.slice(1, -1).replace(/\\(["\\])/g, "$1").trim();
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'").trim();
  return v;
}

export function parseTopicHeader(text: string): TopicHeader {
  const lead = /^(?:\s*\r?\n|#{1,6}[ \t]+[^\r\n]*\r?\n)*/.exec(text)?.[0] ?? "";
  const heading = /^#{1,6}[ \t]+([^\r\n]+)/m.exec(lead)?.[1]?.trim() ?? "";
  const lines = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text.slice(lead.length))?.[1]?.split(/\r?\n/) ?? [];
  const fields = new Map<string, string>();
  const aliases: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const field = /^(title|description|aliases|tags)\s*:\s*(.*)$/.exec(lines[i] ?? "");
    if (!field) continue;
    const [, key = "", raw = ""] = field;
    const value = raw.trim();
    if (key === "title" || key === "description") {
      const parsed = unquote(value).slice(0, 160);
      if (parsed === "") fields.delete(key);
      else fields.set(key, parsed);
      continue;
    }
    const items: string[] = [];
    if (value.startsWith("[")) items.push(...value.replace(/^\[|\]$/g, "").split(","));
    else if (value !== "") items.push(...value.split(","));
    else while (/^\s*-\s+/.test(lines[i + 1] ?? "")) items.push((lines[(i += 1)] ?? "").replace(/^\s*-\s+/, ""));
    for (const item of items.map(unquote)) if (item !== "" && !aliases.includes(item)) aliases.push(item.slice(0, 40));
  }
  const title = fields.get("title") ?? (heading === "" ? undefined : heading.slice(0, 160));
  const description = fields.get("description");
  return { ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }), aliases: aliases.slice(0, 12) };
}

export function readTopicHead(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function renderTopicIndex(topics: readonly { name: string; header: TopicHeader }[]): string {
  if (topics.length === 0) return "";
  const ordered = [...topics].sort((a, b) => a.name.localeCompare(b.name)).sort((a, b) => Number(a.name === "archive.md") - Number(b.name === "archive.md"));
  const lines: string[] = [];
  let length = 0;
  let omitted = 0;
  for (const { name, header } of ordered) {
    const about = name === "archive.md"
      ? "older notes moved out of MEMORY.md, kept for the record"
      : [header.title ?? "", header.description ?? ""].filter((part) => part !== "").join(" — ");
    const also = header.aliases.length > 0 ? ` (also: ${header.aliases.join(", ")})` : "";
    const line = `- memory/${name}${about === "" ? "" : ` — ${about}`}${also}`.replace(/\s+/g, " ");
    if (lines.length >= TOPIC_INDEX_MAX_TOPICS || length + line.length + 1 > TOPIC_INDEX_MAX_CHARS) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    length += line.length + 1;
  }
  if (omitted > 0) lines.push(`- …and ${omitted} more in memory/`);
  return lines.join("\n");
}

const PLAIN_YAML_VALUE = /^[^\s:#[\]{},&*!|>'"%@`?\\-][^\n\r:#[\]{}\\]*[^\s:#[\]{}\\]$|^[^\s:#[\]{},&*!|>'"%@`?\\-]$/;
const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim().slice(0, 160);
function yamlScalar(value: string): string {
  const clean = oneLine(value);
  return PLAIN_YAML_VALUE.test(clean) ? clean : JSON.stringify(clean);
}

/** A new topic file: its frontmatter, then its first entry. */
export function newTopicText(title: string, description: string | undefined, entry: string): string {
  const about = oneLine(description ?? "");
  return `---\ntitle: ${yamlScalar(oneLine(title))}\n${about === "" ? "" : `description: ${yamlScalar(about)}\n`}---\n\n${entry}\n`;
}
