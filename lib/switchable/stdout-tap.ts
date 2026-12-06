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
type Writable = { write(chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean };

const INSTALLED = Symbol.for("bots-sidebar.switchable.stdout-tap");

export function installStdoutTap(
  stream: Writable,
  transform: (line: string) => readonly string[],
  onError: (error: unknown) => void = () => undefined,
) {
  if (Reflect.get(stream, INSTALLED) === true) throw new Error("The switchable bridge's stdout tap is already installed.");
  // Kept by reference so uninstall restores the very same function.
  const original: unknown = Reflect.get(stream, "write");
  if (typeof original !== "function") throw new Error("The switchable bridge's stdout has no write.");
  const real = (data: string, callback?: WriteCallback): boolean => {
    const written: unknown = Reflect.apply(original, stream, [data, "utf8", callback]);
    return written === true;
  };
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
    const given = typeof encodingOrCallback === "function" ? encodingOrCallback : maybeCallback;
    const callback = typeof given === "function" ? (error?: Error | null) => { Reflect.apply(given, undefined, [error]); } : undefined;
    const encoding = typeof encodingOrCallback === "string" && Buffer.isEncoding(encodingOrCallback) ? encodingOrCallback : undefined;
    if (typeof chunk === "string") pending += encoding !== undefined && encoding !== "utf8" && encoding !== "utf-8" ? decoder.write(Buffer.from(chunk, encoding)) : chunk;
    else if (chunk instanceof Uint8Array) pending += decoder.write(chunk);
    let out = "";
    for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      out += line === "" ? "\n" : outgoing(line);
    }
    if (out === "") {
      // Nothing complete yet: the bytes are held, which is a successful write.
      if (callback) queueMicrotask(() => { callback(null); });
      return true;
    }
    return real(out, callback);
  };
  stream.write = tapped;
  Reflect.set(stream, INSTALLED, true);

  return {
    /** Writes one already-framed line (newline added) straight to the real stream. */
    emit: (line: string) => real(`${line}\n`),
    uninstall() {
      if (stream.write === tapped) Reflect.set(stream, "write", original);
      Reflect.deleteProperty(stream, INSTALLED);
      if (pending !== "") {
        real(pending);
        pending = "";
      }
    },
  };
}
