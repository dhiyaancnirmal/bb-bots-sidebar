import { useRef, useState } from "react";
import { errorText } from "../lib/utils";

/**
 * One async action at a time, for a dialog's buttons: a second press while one runs does nothing,
 * `pending` drives the busy copy, and a failure becomes `error` (cleared when the next run starts).
 */
export function useAction() {
  const running = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<void>, rethrow = false) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(errorText(cause));
      if (rethrow) throw cause;
    } finally {
      running.current = false;
      setPending(false);
    }
  };
  return { pending, error, setError, running, run };
}
