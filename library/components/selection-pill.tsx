import { Download } from "lucide-react";
import { Button } from "@/components/ui";

export type PillStep = { kind: "actions" } | { kind: "working"; done: number; total: number };

/**
 * The floating selection pill. OpenBot's carries Download, Move and Delete; originals here are never
 * deleted or moved, so this one keeps the count and Save.
 */
export function SelectionPill({ open, step, count, saveCount, onSave }: {
  open: boolean; step: PillStep; count: number; saveCount: number; onSave: () => void;
}) {
  const progress = step.kind === "working" ? step.done / step.total : undefined;
  return (
    <div className="library-pill" role="group" aria-label="Selected files" data-open={open ? "" : undefined} aria-hidden={open ? undefined : true} inert={!open}>
      {progress !== undefined ? <span className="library-pill-progress" style={{ width: `${progress * 100}%` }} aria-hidden="true" /> : null}
      <div className="library-pill-face">
        {step.kind === "actions" ? (
          <>
            <output className="library-pill-count"><span>{count} selected</span></output>
            <span className="library-pill-rule" aria-hidden="true" />
            <Button variant="ghost" size="sm" className="library-pill-button" disabled={saveCount === 0} onClick={onSave}>
              <Download aria-hidden="true" />
              Save
            </Button>
          </>
        ) : (
          <output className="library-pill-text library-pill-status">Saving {Math.min(step.done + 1, step.total)} of {step.total}</output>
        )}
      </div>
    </div>
  );
}
