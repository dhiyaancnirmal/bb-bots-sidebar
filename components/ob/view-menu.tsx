import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { VIEW_GROUP_OPTIONS, type ViewGroupBy, type ViewPrefs, type ViewSort } from "../../lib/bot-view";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { Check, SlidersHorizontal } from "./icons";

const SHOW: readonly { key: "showNeedsYou" | "showCompleted" | "showHidden"; label: string }[] = [
  { key: "showNeedsYou", label: "Needs you" }, { key: "showCompleted", label: "Completed" }, { key: "showHidden", label: "Hidden bots and groups" },
];

/** The sidebar's View menu: how conversations are grouped, how they are ordered, which extras show, and where sections and projects are created. */
export function ViewMenu({ prefs, onChange, onOpenChange, onCreateSection, onCreateProject, onCloseAutoFocus }: {
  prefs: ViewPrefs; onChange: (patch: Partial<ViewPrefs>) => void; onOpenChange: (open: boolean) => void;
  onCreateSection: () => void; onCreateProject: () => void; onCloseAutoFocus: (event: Event) => void;
}) {
  const portalScope = usePortalScopeProps();
  const current = VIEW_GROUP_OPTIONS.find((option) => option.id === prefs.groupBy)?.label ?? "Agent";
  return <DropdownMenu.Root onOpenChange={onOpenChange}>
    <DropdownMenu.Trigger asChild>
      <button type="button" className="ob-view-button" aria-label={`View: grouped by ${current}`} title="View">
        <SlidersHorizontal /><span className="ob-view-label">View</span><span className="ob-view-current">{current}</span>
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} align="start" sideOffset={4} aria-label="View" className="ob-menu ob-view-menu" onCloseAutoFocus={onCloseAutoFocus}>
      <DropdownMenu.Label className="ob-menu-label">Group by</DropdownMenu.Label>
      <DropdownMenu.RadioGroup value={prefs.groupBy} onValueChange={(value) => onChange({ groupBy: value as ViewGroupBy })}>
        {VIEW_GROUP_OPTIONS.map((option) => <DropdownMenu.RadioItem key={option.id} value={option.id} className="ob-menu-item ob-menu-check">
          <span className="ob-menu-check-slot"><DropdownMenu.ItemIndicator><Check /></DropdownMenu.ItemIndicator></span>{option.label}
        </DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup>
      <DropdownMenu.Separator className="ob-menu-separator" />
      <DropdownMenu.Label className="ob-menu-label">Sort by</DropdownMenu.Label>
      <DropdownMenu.RadioGroup value={prefs.sort} onValueChange={(value) => onChange({ sort: value as ViewSort })}>
        {([["recent", "Recent activity"], ["manual", "Manual"]] as const).map(([value, label]) => <DropdownMenu.RadioItem key={value} value={value} className="ob-menu-item ob-menu-check">
          <span className="ob-menu-check-slot"><DropdownMenu.ItemIndicator><Check /></DropdownMenu.ItemIndicator></span>{label}
        </DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup>
      <DropdownMenu.Separator className="ob-menu-separator" />
      <DropdownMenu.Label className="ob-menu-label">Show</DropdownMenu.Label>
      {SHOW.map(({ key, label }) => <DropdownMenu.CheckboxItem key={key} checked={prefs[key]} onCheckedChange={(checked) => onChange({ [key]: checked })} onSelect={(event) => event.preventDefault()} className="ob-menu-item ob-menu-check">
        <span className="ob-menu-check-slot"><DropdownMenu.ItemIndicator><Check /></DropdownMenu.ItemIndicator></span>{label}
      </DropdownMenu.CheckboxItem>)}
      <DropdownMenu.Separator className="ob-menu-separator" />
      <DropdownMenu.Label className="ob-menu-label">Create</DropdownMenu.Label>
      <DropdownMenu.Item className="ob-menu-item ob-menu-check" onSelect={onCreateSection}><span className="ob-menu-check-slot" />Section</DropdownMenu.Item>
      <DropdownMenu.Item className="ob-menu-item ob-menu-check" onSelect={onCreateProject}><span className="ob-menu-check-slot" />Project…</DropdownMenu.Item>
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu.Root>;
}
