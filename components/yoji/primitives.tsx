import "../../yoji-tokens.css";
import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cn } from "../../lib/utils";

export type YojiDensity = "default" | "compact" | "task" | "document";
export type YojiStatus =
  | "working"
  | "waiting"
  | "error"
  | "failed"
  | "success"
  | "done"
  | "unread"
  | "decision"
  | "idle";

export interface YojiDenseRowProps extends React.HTMLAttributes<HTMLDivElement> {
  asChild?: boolean;
  density?: YojiDensity;
  selected?: boolean;
  active?: boolean;
  disabled?: boolean;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
}

/** Dense operational row shell. Use asChild with a link/button when it navigates or acts. */
export const YojiDenseRow = React.forwardRef<HTMLDivElement, YojiDenseRowProps>(
  ({ asChild = false, density = "default", selected = false, active = false, disabled = false, leading, trailing, className, children, ...props }, ref) => {
    const shellProps = {
      className: cn("yoji-row", className),
      "data-density": density,
      "data-selected": selected ? "true" : undefined,
      "data-active": active ? "true" : undefined,
      "data-disabled": disabled ? "true" : undefined,
      "data-yoji-focus-ring": "inset",
      "aria-disabled": disabled || undefined,
      ...props,
    };
    if (asChild) {
      // Slot accepts exactly one element. Consumers composing a link/button own
      // its internal leading/content/trailing markup in that mode.
      return <Slot ref={ref} {...shellProps}>{children}</Slot>;
    }
    return (
      <div ref={ref} {...shellProps}>
        {leading !== undefined ? <span className="yoji-row-leading" aria-hidden="true">{leading}</span> : null}
        <span className="yoji-row-content">{children}</span>
        {trailing !== undefined ? <span className="yoji-row-trailing">{trailing}</span> : null}
      </div>
    );
  },
);
YojiDenseRow.displayName = "YojiDenseRow";

export interface YojiStatusDotProps extends React.HTMLAttributes<HTMLSpanElement> {
  status: YojiStatus;
  /** Accessible state name when the dot is not adjacent to visible status text. */
  label?: string;
  size?: "default" | "large";
}

/** Non-text status cue. Pass label when it is standalone; color is never the only cue. */
export function YojiStatusDot({ status, label, size = "default", className, ...props }: YojiStatusDotProps) {
  return (
    <span
      className={cn("yoji-status-dot", className)}
      data-status={status}
      data-size={size === "large" ? "large" : undefined}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      {...props}
    />
  );
}

export interface YojiStatusPillProps extends React.HTMLAttributes<HTMLSpanElement> {
  status: YojiStatus;
  children: React.ReactNode;
}

export function YojiStatusPill({ status, className, children, ...props }: YojiStatusPillProps) {
  return (
    <span className={cn("yoji-pill yoji-status-pill", className)} data-status={status} {...props}>
      <YojiStatusDot status={status} />
      <span>{children}</span>
    </span>
  );
}

export interface YojiBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  children: React.ReactNode;
}

/** Compact numeric/count badge with tabular numerals. */
export function YojiBadge({ className, children, ...props }: YojiBadgeProps) {
  return <span className={cn("yoji-badge", className)} {...props}>{children}</span>;
}

export interface YojiProjectPillProps extends React.HTMLAttributes<HTMLSpanElement> {
  name: string;
  color?: string;
}

/** Quiet project metadata pill. Color is decorative; the project name stays visible. */
export function YojiProjectPill({ name, color, className, style, ...props }: YojiProjectPillProps) {
  const mergedStyle = color
    ? { ...style, "--yoji-project-color": color } as React.CSSProperties
    : style;
  return (
    <span className={cn("yoji-pill yoji-project-pill", className)} style={mergedStyle} {...props}>
      <span className="yoji-project-color" aria-hidden="true" />
      <span>{name}</span>
    </span>
  );
}

export interface YojiMachinePillProps extends React.HTMLAttributes<HTMLSpanElement> {
  name: string;
  status?: Extract<YojiStatus, "working" | "idle" | "error">;
}

function MachineIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  );
}

/** Machine/host metadata pill, optionally carrying a visible status word plus dot. */
export function YojiMachinePill({ name, status, className, ...props }: YojiMachinePillProps) {
  return (
    <span className={cn("yoji-pill yoji-machine-pill", className)} data-status={status} {...props}>
      <MachineIcon />
      <span>{name}</span>
      {status ? (
        <>
          <YojiStatusDot status={status} />
          <span className="yoji-sr-only">{status}</span>
        </>
      ) : null}
    </span>
  );
}

export interface YojiSectionHeadingProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title: React.ReactNode;
  count?: number;
  action?: React.ReactNode;
}

/** Muted operational section label with optional tabular count and one trailing action. */
export function YojiSectionHeading({ title, count, action, className, ...props }: YojiSectionHeadingProps) {
  return (
    <div className={cn("yoji-section-heading", className)} {...props}>
      <h2 className="yoji-section-heading-title">{title}</h2>
      {count !== undefined ? <span className="yoji-section-heading-count">{count}</span> : null}
      {action ? <span className="yoji-section-heading-action">{action}</span> : null}
    </div>
  );
}

export interface YojiCardShellProps extends React.HTMLAttributes<HTMLDivElement> {
  padding?: "compact" | "default" | "spacious";
  selected?: boolean;
  interactive?: boolean;
}

/** Generic Yoji card surface: inset highlight, hairline border, small layered shadow. */
export const YojiCardShell = React.forwardRef<HTMLDivElement, YojiCardShellProps>(
  ({ padding = "default", selected = false, interactive = false, className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn("yoji-card", className)}
      data-padding={padding}
      data-selected={selected ? "true" : undefined}
      data-interactive={interactive ? "true" : undefined}
      data-yoji-focus-ring={interactive ? "round" : undefined}
      {...props}
    />
  ),
);
YojiCardShell.displayName = "YojiCardShell";

export interface YojiEmptyStateProps extends Omit<React.HTMLAttributes<HTMLElement>, "title"> {
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  action?: React.ReactNode;
}

/** Centered muted empty state with a 36px icon well and one optional action. */
export function YojiEmptyState({ title, description, icon, action, className, ...props }: YojiEmptyStateProps) {
  const headingId = React.useId();
  return (
    <section className={cn("yoji-empty-state", className)} aria-labelledby={headingId} {...props}>
      {icon ? <span className="yoji-empty-icon" aria-hidden="true">{icon}</span> : null}
      <h3 className="yoji-empty-title" id={headingId}>{title}</h3>
      {description ? <p className="yoji-empty-description">{description}</p> : null}
      {action ? <div className="yoji-empty-action">{action}</div> : null}
    </section>
  );
}

export interface YojiSkeletonRowsProps extends React.HTMLAttributes<HTMLDivElement> {
  count?: number;
  density?: Exclude<YojiDensity, "default">;
  label?: string;
}

const skeletonWidths = [
  ["58%", "34%"],
  ["64%", "28%"],
  ["47%", "39%"],
  ["71%", "31%"],
] as const;

/** Row-shaped loading placeholder; status text keeps loading perceptible without motion. */
export function YojiSkeletonRows({ count = 3, density, label = "Loading rows", className, ...props }: YojiSkeletonRowsProps) {
  const rows = Array.from({ length: Math.max(0, Math.floor(count)) }, (_, index) => index);
  return (
    <div className={cn("yoji-skeleton-rows", className)} role="status" aria-label={label} {...props}>
      <span className="yoji-sr-only">{label}</span>
      {rows.map((index) => {
        const [titleWidth, subtitleWidth] = skeletonWidths[index % skeletonWidths.length]!;
        return (
          <div className="yoji-skeleton-row" data-density={density} aria-hidden="true" key={index}>
            <span className="yoji-skeleton-piece yoji-skeleton-avatar" data-yoji-motion="reduced-safe" />
            <span className="yoji-skeleton-lines">
              <span
                className="yoji-skeleton-piece yoji-skeleton-title"
                data-yoji-motion="reduced-safe"
                style={{ "--yoji-skeleton-title-width": titleWidth } as React.CSSProperties}
              />
              <span
                className="yoji-skeleton-piece yoji-skeleton-subtitle"
                data-yoji-motion="reduced-safe"
                style={{ "--yoji-skeleton-subtitle-width": subtitleWidth } as React.CSSProperties}
              />
            </span>
          </div>
        );
      })}
    </div>
  );
}
