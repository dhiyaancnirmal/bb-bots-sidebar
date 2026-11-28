// File classification, ported from OpenBot's team-client stored-files.ts and
// brand file-reference.ts. Pure functions, shared by the server and the page.

export type FileType = "images" | "documents" | "code" | "spreadsheets" | "media" | "other";
export type FileTypeFilter = "all" | FileType;

export const FILE_TYPE_FILTERS: ReadonlyArray<{ value: FileTypeFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "images", label: "Images" },
  { value: "documents", label: "Documents" },
  { value: "code", label: "Code" },
  { value: "spreadsheets", label: "Spreadsheets" },
  { value: "media", label: "Audio and video" },
  { value: "other", label: "Other" },
];

const DOCUMENT_EXTENSIONS = new Set(["doc", "docx", "md", "odt", "pdf", "ppt", "pptx", "rtf", "txt", "diff", "patch", "log"]);
const CODE_EXTENSIONS = new Set([
  "c", "cc", "cpp", "cs", "css", "go", "html", "java", "js", "json", "jsx", "php", "py", "rb", "rs", "sh", "sql",
  "swift", "ts", "tsx", "vue", "yaml", "yml", "mjs", "cjs", "toml",
]);
const SPREADSHEET_EXTENSIONS = new Set(["csv", "numbers", "ods", "tsv", "xls", "xlsx"]);
const MEDIA_EXTENSIONS = new Set(["aac", "flac", "m4a", "mov", "mp3", "mp4", "ogg", "wav", "webm"]);
const IMAGE_EXTENSIONS = new Set(["avif", "gif", "heic", "jpeg", "jpg", "png", "svg", "webp"]);

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLocaleLowerCase();
}

export function isImageName(name: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(name));
}

export function fileTypeOf(file: { name: string; mimeType?: string | null }): FileType {
  const extension = extensionOf(file.name);
  // The extension decides first: a server answers `.ts` (TypeScript) with video/mp2t. The mime type only
  // classifies files whose extension says nothing.
  if (IMAGE_EXTENSIONS.has(extension)) return "images";
  if (MEDIA_EXTENSIONS.has(extension)) return "media";
  if (SPREADSHEET_EXTENSIONS.has(extension)) return "spreadsheets";
  if (CODE_EXTENSIONS.has(extension)) return "code";
  if (DOCUMENT_EXTENSIONS.has(extension)) return "documents";
  const mime = file.mimeType ?? "";
  if (mime.startsWith("image/")) return "images";
  if (mime.startsWith("audio/") || mime.startsWith("video/")) return "media";
  return "other";
}

const ARCHIVE = ["7z", "gz", "rar", "tar", "zip"];
const CODE_BADGES = new Set([
  "c", "cc", "cpp", "cs", "css", "go", "html", "java", "js", "jsx", "json", "md", "php", "py", "rb", "rs", "sql",
  "swift", "ts", "tsx", "vue",
]);
const DOCUMENT_BADGES = new Set(["doc", "docx", "odt", "pdf", "rtf"]);
const DATA_BADGES = new Set(["csv", "ods", "xls", "xlsx"]);
const PRESENTATION_BADGES = new Set(["odp", "ppt", "pptx"]);
const MEDIA_BADGES = new Set(["avi", "flac", "m4a", "mkv", "mov", "mp3", "mp4", "ogg", "wav", "webm"]);
const BADGED = new Set([
  ...CODE_BADGES, ...DOCUMENT_BADGES, ...IMAGE_EXTENSIONS, ...ARCHIVE, ...DATA_BADGES, ...PRESENTATION_BADGES, ...MEDIA_BADGES,
]);

export type FileTone = "source" | "script" | "markup" | "style" | "data" | "document" | "media" | "default";

const BLUE = new Set(["c", "cc", "cpp", "md", "py", "ts", "tsx", "doc", "docx", "odt", "rtf"]);
const YELLOW = new Set(["js", "jsx", "json", ...ARCHIVE]);
const ORANGE = new Set(["html", "java", "rs", "swift", ...PRESENTATION_BADGES]);
const TEAL = new Set(["css", "go", "sql"]);
const GREEN = new Set(["vue", ...DATA_BADGES]);
const RED = new Set(["rb", "pdf"]);
const PINK = new Set([...IMAGE_EXTENSIONS, ...MEDIA_BADGES]);

export function fileTone(name: string): FileTone {
  const extension = extensionOf(name);
  if (BLUE.has(extension)) return "source";
  if (YELLOW.has(extension)) return "script";
  if (ORANGE.has(extension)) return "markup";
  if (TEAL.has(extension)) return "style";
  if (GREEN.has(extension)) return "data";
  if (RED.has(extension)) return "document";
  if (PINK.has(extension)) return "media";
  return "default";
}

/** The short badge shown in a file's square: its extension, four letters at most. */
export function fileBadge(name: string): string {
  const extension = extensionOf(name);
  if (BADGED.has(extension)) return extension.slice(0, 4).toLocaleUpperCase();
  if (extension === "txt") return "TXT";
  return extension.slice(0, 4).toLocaleUpperCase() || "FILE";
}

export function fileName(path: string): string {
  return path.replaceAll("\\", "/").split("/").at(-1) || path;
}

const UNITS = ["B", "KB", "MB", "GB"];
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = unit === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${UNITS[unit]}`;
}
