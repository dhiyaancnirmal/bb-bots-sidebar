// Pure, browser-safe boundary helpers shared by server and UI modules. No Node builtins.

export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): string | null {
  return isRecord(error) && typeof error.code === "string" ? error.code : null;
}

export function errorStatus(error: unknown): number | null {
  return isRecord(error) && typeof error.status === "number" ? error.status : null;
}

export function errorName(error: unknown): string | null {
  return isRecord(error) && typeof error.name === "string" ? error.name : null;
}

/** BB answers a missing thread or resource with HTTP 404 ("HTTP 404: Thread not found"). */
export function isNotFound(error: unknown): boolean {
  return errorStatus(error) === 404 || (error instanceof Error && /^HTTP 404\b/.test(error.message));
}

export function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Validates that a value is JSON-serializable and strips `undefined` properties from objects so
 * cross-plugin RPC calls satisfy the SDK's `JsonValue` contract without type assertions.
 */
export function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite number is not a valid JSON value.");
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : toJsonValue(item)));
  }
  if (isRecord(value)) {
    const out: JsonObject = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = toJsonValue(entry);
    }
    return out;
  }
  throw new TypeError(`Value of type ${typeof value} is not a valid JSON value.`);
}
