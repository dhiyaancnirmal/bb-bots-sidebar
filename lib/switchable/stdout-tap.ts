// The stock ACP bridge writes its JSON-RPC lines straight to process.stdout and offers no
// writer hook, so the switchable bridge has to see those lines on their way out. This tap is
// the one narrow place that happens, and it keeps the stream's contract:
//  - installed once per stream (a second install is refused, never stacked);
//  - partial chunks are buffered until their newline; Buffers decode with a StringDecoder so a
//    split multi-byte character survives; the caller's encoding and callback are honoured;
//  - the real write's return value (backpressure) is returned to the caller;
//  - a transform that throws forwards the original line untouched, so a bug in the switch
//    layer can never eat a response the runtime is waiting for;
//  - the bridge's own messages go out through `emit`, which bypasses the transform.
import { StringDecoder } from "node:string_decoder";

type WriteCallback = (error?: Error | null) => void;
type Writable = { write: (...args: any[]) => boolean };

const INSTALLED = Symbol.for("bots-sidebar.switchable.stdout-tap");

export type StdoutTap = {
  /** Writes one already-framed line (newline added) straight to the real stream. */
  emit(line: string): boolean;
  uninstall(): void;
};

export function installStdoutTap(
  stream: Writable,
  transform: (line: string) => readonly string[],
  onError: (error: unknown) => void = () => {},
): StdoutTap {
  const marked = stream as Writable & { [INSTALLED]?: true };
  if (marked[INSTALLED]) throw new Error("The switchable bridge's stdout tap is already installed.");
  const original = stream.write;
  const real = (data: string, callback?: WriteCallback): boolean => original.call(stream, data, "utf8", callback);
  const decoder = new StringDecoder("utf8");
  let pending = "";

  function outgoing(line: string): string {
    let lines: readonly string[];
    try {
      lines = transform(line);
    } catch (error) {
      onError(error);
      lines = [line];
    }
    return lines.map((value) => `${value}\n`).join("");
  }

  const tapped = function write(chunk: unknown, encodingOrCallback?: unknown, maybeCallback?: unknown): boolean {
    const callback = (typeof encodingOrCallback === "function" ? encodingOrCallback : maybeCallback) as WriteCallback | undefined;
    const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback as BufferEncoding : undefined;
    pending += typeof chunk === "string"
      ? (encoding && encoding !== "utf8" && encoding !== "utf-8" ? decoder.write(Buffer.from(chunk, encoding)) : chunk)
      : decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    let out = "";
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      out += line ? outgoing(line) : "\n";
    }
    if (!out) {
      // Nothing complete yet: the bytes are held, which is a successful write.
      if (callback) queueMicrotask(() => callback(null));
      return true;
    }
    return real(out, callback);
  };
  marked.write = tapped;
  marked[INSTALLED] = true;

  return {
    emit: (line) => real(`${line}\n`),
    uninstall() {
      if (marked.write === tapped) marked.write = original;
      delete marked[INSTALLED];
      if (pending) {
        real(pending);
        pending = "";
      }
    },
  };
}
