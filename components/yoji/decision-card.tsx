import "../../yoji-tokens.css";
import * as React from "react";
import { cn } from "../../lib/utils";

export interface YojiDecisionAction {
  id: string;
  label: React.ReactNode;
  emphasis?: "lead" | "secondary" | "ghost";
  disabled?: boolean;
}

export interface YojiDecisionImage {
  src: string;
  alt: string;
  caption?: React.ReactNode;
}

export interface YojiDecisionSettlement {
  outcome: "approved" | "rejected" | "answered";
  label: React.ReactNode;
  detail?: React.ReactNode;
}

export interface YojiDecisionCardProps extends Omit<React.HTMLAttributes<HTMLElement>, "title"> {
  kind?: React.ReactNode;
  title: React.ReactNode;
  summary?: React.ReactNode;
  metadata?: React.ReactNode;
  images?: YojiDecisionImage[];
  actions?: YojiDecisionAction[];
  onAction?: (actionId: string) => void;
  otherPlaceholder?: string;
  onOther?: (text: string) => void;
  settlement?: YojiDecisionSettlement;
  expanded?: boolean;
  defaultExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  icon?: React.ReactNode;
}

function DecisionIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m5 12 4.2 4.2L19 6" />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

function AnsweredIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}

function outcomeIcon(outcome: YojiDecisionSettlement["outcome"]) {
  if (outcome === "approved") return <CheckIcon />;
  if (outcome === "rejected") return <CrossIcon />;
  return <AnsweredIcon />;
}

function actionEmphasis(action: YojiDecisionAction, index: number) {
  return action.emphasis ?? (index === 0 ? "lead" : "secondary");
}

/**
 * Presentational Yoji decision/ship card.
 *
 * It owns no RPC, persistence, draft storage, or settlement behavior. Action
 * and Other… callbacks are the integration boundary; settled expansion is the
 * only local UI state and can be controlled with expanded/onExpandedChange.
 */
export function YojiDecisionCard({
  kind = "Decision",
  title,
  summary,
  metadata,
  images,
  actions,
  onAction,
  otherPlaceholder = "Other…",
  onOther,
  settlement,
  expanded,
  defaultExpanded = false,
  onExpandedChange,
  icon,
  className,
  ...props
}: YojiDecisionCardProps) {
  const reactId = React.useId();
  const titleId = `${reactId}-title`;
  const detailsId = `${reactId}-details`;
  const [uncontrolledExpanded, setUncontrolledExpanded] = React.useState(defaultExpanded);
  const isExpanded = expanded ?? uncontrolledExpanded;
  const [otherDraft, setOtherDraft] = React.useState("");

  const setExpanded = (next: boolean) => {
    if (expanded === undefined) setUncontrolledExpanded(next);
    onExpandedChange?.(next);
  };
  const submitOther = () => {
    const text = otherDraft.trim();
    if (!text || !onOther) return;
    onOther(text);
    setOtherDraft("");
  };

  if (settlement) {
    return (
      <article
        className={cn("yoji-decision-card yoji-decision-card-settled", className)}
        data-state="settled"
        data-expanded={isExpanded ? "true" : "false"}
        data-yoji-motion="reduced-safe"
        {...props}
      >
        <button
          type="button"
          className="yoji-decision-settled-button"
          aria-expanded={isExpanded}
          aria-controls={detailsId}
          data-yoji-focus-ring="round"
          onClick={() => setExpanded(!isExpanded)}
        >
          <span className="yoji-decision-settled-mark" data-outcome={settlement.outcome}>
            {outcomeIcon(settlement.outcome)}
          </span>
          <span className="yoji-decision-settled-lines">
            <span className="yoji-decision-settled-label">{settlement.label}</span>
            <span className="yoji-decision-settled-detail">{settlement.detail ?? title}</span>
          </span>
        </button>
        <div className="yoji-decision-settled-details" id={detailsId} hidden={!isExpanded}>
          <h3 className="yoji-decision-title" id={titleId}>{title}</h3>
          {summary ? <p className="yoji-decision-summary">{summary}</p> : null}
          {metadata ? <div className="yoji-decision-metadata">{metadata}</div> : null}
        </div>
      </article>
    );
  }

  return (
    <article
      className={cn("yoji-decision-card", className)}
      data-state="open"
      data-yoji-motion="reduced-safe"
      aria-labelledby={titleId}
      {...props}
    >
      <div className="yoji-decision-kind">{icon ?? <DecisionIcon />}<span>{kind}</span></div>
      <h3 className="yoji-decision-title" id={titleId}>{title}</h3>
      {summary ? <p className="yoji-decision-summary">{summary}</p> : null}
      {metadata ? <div className="yoji-decision-metadata">{metadata}</div> : null}
      {images?.length ? (
        <div className="yoji-decision-thumbs">
          {images.map((image) => (
            <figure className="yoji-decision-thumb" key={image.src}>
              <img src={image.src} alt={image.alt} />
              {image.caption ? <figcaption>{image.caption}</figcaption> : null}
            </figure>
          ))}
        </div>
      ) : null}
      {actions?.length ? (
        <div className="yoji-decision-actions" role="group" aria-label="Decision actions">
          {actions.map((action, index) => {
            const emphasis = actionEmphasis(action, index);
            return (
              <button
                type="button"
                className="yoji-decision-action"
                data-emphasis={emphasis}
                data-action-id={action.id}
                data-yoji-focus-ring={emphasis === "lead" ? "gap" : "round"}
                disabled={action.disabled}
                key={action.id}
                onClick={() => onAction?.(action.id)}
              >
                {action.label}
              </button>
            );
          })}
        </div>
      ) : null}
      {onOther ? (
        <div className="yoji-decision-other">
          <label className="yoji-sr-only" htmlFor={`${reactId}-other`}>Other decision response</label>
          <input
            className="yoji-decision-other-input"
            id={`${reactId}-other`}
            value={otherDraft}
            placeholder={otherPlaceholder}
            onChange={(event) => setOtherDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submitOther();
              }
            }}
          />
          <button
            type="button"
            className="yoji-decision-other-submit"
            data-yoji-focus-ring="round"
            disabled={!otherDraft.trim()}
            onClick={submitOther}
          >
            Reply
          </button>
        </div>
      ) : null}
    </article>
  );
}
