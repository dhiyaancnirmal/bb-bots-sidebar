// Synthetic Library fixture. One definition feeds both sides of the comparison:
//   node fixture.mjs write <dir> <dir> ...   writes the files of each fixture thread into a directory
//   node fixture.mjs json                    prints the fixture as JSON (thread ids "t1".."t4")
// Everything here is made up; nothing comes from a real thread.
import { mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { join, dirname } from "node:path";
import { deflateSync } from "node:zlib";

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};

/** A w x h gradient PNG between two RGB colors. */
export function png(w, h, from, to) {
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) {
      const t = (x / (w - 1) + y / (h - 1)) / 2;
      for (let c = 0; c < 3; c++) row[1 + x * 3 + c] = Math.round(from[c] + (to[c] - from[c]) * t);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const text = (s) => Buffer.from(s, "utf8");
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1)).join("\n") + "\n";
const DAY = 86_400_000;

// ageMs is how long before "now" the file was written; it sets the modified time.
export const FIXTURE = [
  { id: "t1", files: [
    { path: "settings-audit.md", body: () => text(lines(40, (i) => `Finding ${i}: the settings page row ${i} needs a clearer label.`)), ageMs: 2 * 3600_000 },
    { path: "mockups/settings-before.png", body: () => png(640, 400, [88, 76, 252], [196, 120, 255]), ageMs: 3 * 3600_000 },
    { path: "mockups/settings-after.png", body: () => png(640, 480, [30, 160, 200], [90, 230, 170]), ageMs: 3 * 3600_000 },
    { path: "patch/settings.diff", body: () => text(lines(24, (i) => `+ line ${i} of the settings change`)), ageMs: 5 * 3600_000 },
  ] },
  { id: "t2", files: [
    { path: "empty-state-plan.md", body: () => text(lines(18, (i) => `Step ${i}: show the empty state illustration, then the call to action.`)), ageMs: DAY + 3600_000 },
    { path: "empty-state.png", body: () => png(480, 480, [240, 120, 60], [250, 200, 90]), ageMs: DAY + 2 * 3600_000 },
    { path: "copy/strings.json", body: () => text(JSON.stringify({ title: "Nothing here yet", body: "Files agents make show up here." }, null, 2)), ageMs: DAY + 3 * 3600_000 },
  ] },
  { id: "t3", files: [
    { path: "release-notes.md", body: () => text(lines(60, (i) => `- Change ${i}: tidy the ${i}th screen.`)), ageMs: 4 * DAY },
    { path: "changelog.csv", body: () => text("version,date,notes\n1.2.0,2026-11-20,Faster search\n1.2.1,2026-11-24,Fixes\n"), ageMs: 4 * DAY },
    { path: "scripts/bump.ts", body: () => text(lines(30, (i) => `export const step${i} = () => ${i};`)), ageMs: 5 * DAY },
    { path: "banner.png", body: () => png(800, 320, [220, 60, 120], [90, 70, 230]), ageMs: 4 * DAY + 3600_000 },
  ] },
  { id: "t4", files: [
    { path: "hello.txt", body: () => text("Hello from the loose chat.\n"), ageMs: 9 * DAY },
    { path: "notes/ideas.md", body: () => text(lines(8, (i) => `Idea ${i}`)), ageMs: 9 * DAY },
  ] },
];

export function writeFixture(thread, dir, now = Date.now()) {
  for (const file of thread.files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.body());
    const when = new Date(now - file.ageMs);
    utimesSync(target, when, when);
  }
}

if (process.argv[1] && process.argv[1].endsWith("fixture.mjs")) {
  const [command, ...dirs] = process.argv.slice(2);
  // FIXTURE_NOW (ms) pins "now", so the dev instance and the reference page agree on every date.
  if (command === "write") FIXTURE.forEach((thread, i) => dirs[i] && writeFixture(thread, dirs[i], Number(process.env.FIXTURE_NOW) || Date.now()));
  else if (command === "json") console.log(JSON.stringify(FIXTURE.map((t) => ({ id: t.id, files: t.files.map((f) => ({ path: f.path, bytes: f.body().length, ageMs: f.ageMs })) })), null, 1));
  else { console.error("usage: fixture.mjs write <dir>... | json"); process.exit(2); }
}
