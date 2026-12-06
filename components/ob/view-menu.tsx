import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { ReactElement, ReactNode } from "react";
import { VIEW_GROUP_OPTIONS, type ViewPrefs } from "../../lib/bot-view";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { Check, ChevronDown, FolderPlus, ListPlus } from "./icons";

const SHOW: readonly { key: "showNeedsYou" | "showCompleted" | "showHidden"; label: string }[] = [
  { key: "showNeedsYou", label: "Needs you" }, { key: "showCompleted", label: "Completed" }, { key: "showHidden", label: "Hidden bots and groups" },
];
const SORTS = [["recent", "Recent activity"], ["manual", "Manual"]] as const;

/** An unlabelled icon button: its name is both the accessible name and the tooltip. Drawn like BB's own sidebar buttons. */
export function ViewRowButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactElement }) {
  return <Tooltip>
    <TooltipTrigger asChild><button type="button" className="ob-bb-icon-button" aria-label={label} onClick={onClick}>{children}</button></TooltipTrigger>
    <TooltipContent side="bottom" align="end">{label}</TooltipContent>
  </Tooltip>;
}

/**
 * The View row: "Grouped by <grouping>" opens the View menu (grouping, order, extras), and the
 * buttons on the right create a section or a project. Controls and menu use BB's own button and menu look.
 */
export function ViewRow({ prefs, onChange, onOpenChange, onCreateSection, onCreateProject, trailing }: {
  prefs: ViewPrefs; onChange: (patch: Partial<ViewPrefs>) => void; onOpenChange: (open: boolean) => void;
  onCreateSection: () => void; onCreateProject: () => void; trailing?: ReactNode;
}) {
  const portalScope = usePortalScopeProps();
  const current = VIEW_GROUP_OPTIONS.find((option) => option.id === prefs.groupBy)?.label ?? "Agent";
  const check = <span className="ob-bb-menu-check"><DropdownMenu.ItemIndicator><Check /></DropdownMenu.ItemIndicator></span>;
  return <div className="ob-view-row">
    <DropdownMenu.Root onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <button type="button" className="ob-view-trigger" aria-label={`View: grouped by ${current}`}>
          <span className="ob-view-key">Grouped by</span><span className="ob-view-value">{current}</span><ChevronDown className="ob-view-caret" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} align="start" sideOffset={4} aria-label="View" className="ob-bb-menu">
        <DropdownMenu.Label className="ob-bb-menu-label">Group by</DropdownMenu.Label>
        <DropdownMenu.RadioGroup value={prefs.groupBy} onValueChange={(value) => { const option = VIEW_GROUP_OPTIONS.find((entry) => entry.id === value); if (option) onChange({ groupBy: option.id }); }}>
          {VIEW_GROUP_OPTIONS.map((option) => <DropdownMenu.RadioItem key={option.id} value={option.id} className="ob-bb-menu-item">{check}{option.label}</DropdownMenu.RadioItem>)}
        </DropdownMenu.RadioGroup>
        <DropdownMenu.Separator className="ob-bb-menu-separator" />
        <DropdownMenu.Label className="ob-bb-menu-label">Sort by</DropdownMenu.Label>
        <DropdownMenu.RadioGroup value={prefs.sort} onValueChange={(value) => { const sort = SORTS.find(([id]) => id === value); if (sort) onChange({ sort: sort[0] }); }}>
          {SORTS.map(([value, label]) => <DropdownMenu.RadioItem key={value} value={value} className="ob-bb-menu-item">{check}{label}</DropdownMenu.RadioItem>)}
        </DropdownMenu.RadioGroup>
        <DropdownMenu.Separator className="ob-bb-menu-separator" />
        <DropdownMenu.Label className="ob-bb-menu-label">Show</DropdownMenu.Label>
        {SHOW.map(({ key, label }) => <DropdownMenu.CheckboxItem key={key} checked={prefs[key]} onCheckedChange={(checked) => onChange({ [key]: checked })} onSelect={(event) => event.preventDefault()} className="ob-bb-menu-item">{check}{label}</DropdownMenu.CheckboxItem>)}
      </DropdownMenu.Content></DropdownMenu.Portal>
    </DropdownMenu.Root>
    <span className="ob-view-actions">
      <ViewRowButton label="New section" onClick={onCreateSection}><ListPlus /></ViewRowButton>
      <ViewRowButton label="New project" onClick={onCreateProject}><FolderPlus /></ViewRowButton>
      {trailing}
    </span>
  </div>;
}
