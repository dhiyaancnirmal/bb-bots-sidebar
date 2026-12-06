import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AVATAR_COLORS, AVATAR_COLOR_LABELS, AVATAR_EXPRESSIONS, AVATAR_MOTIONS, AVATAR_SHAPES, type BotAvatar } from "../lib/appearance";
import { BotIcon } from "./bot-icon";

const CATEGORIES = [["color", "Color"], ["shape", "Shape"], ["expression", "Expression"], ["motion", "Motion"]] as const;

/** The editor's avatar popover: one category of choices at a time. */
export function AvatarAppearance({ avatar, onChange }: { avatar: BotAvatar; onChange: (avatar: BotAvatar) => void }) {
  const [category, setCategory] = useState<(typeof CATEGORIES)[number][0]>("expression");
  // Shape and expression previews hold still, so the choices don't move under the pointer.
  const previews = (label: string, className: string, buttonClass: string, size: number, options: readonly { id: string; label: string; avatar: BotAvatar; pressed: boolean }[]) =>
    <div role="group" aria-label={label} className={className}>
      {options.map((option) => <Tooltip key={option.id}>
        <TooltipTrigger asChild>
          <Button type="button" variant="ghost" size="icon" className={buttonClass} aria-label={option.label} aria-pressed={option.pressed} onClick={() => onChange(option.avatar)}>
            <BotIcon avatar={{ ...option.avatar, motion: "still" }} expressionLocked size={size} />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{option.label}</TooltipContent>
      </Tooltip>)}
    </div>;
  return <div className="space-y-3">
    <div className="flex items-start justify-between gap-2">
      <div role="group" aria-label="Appearance category" className="flex min-w-0 flex-wrap gap-1">
        {CATEGORIES.map(([id, label]) => <Button key={id} type="button" variant="ghost" size="sm" className="h-7 px-2" aria-pressed={category === id} onClick={() => setCategory(id)}>{label}</Button>)}
      </div>
    </div>
    {category === "color" ? <fieldset>
      <legend className="mb-1.5 text-xs font-medium text-muted-foreground">Color</legend>
      <div className="grid grid-cols-9 gap-0.5">
        {AVATAR_COLORS.map((color) => <Tooltip key={color}>
          <TooltipTrigger asChild>
            <button type="button" className="flex h-8 min-w-0 items-center justify-center rounded-md transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-muted aria-pressed:ring-1 aria-pressed:ring-foreground"
              aria-label={AVATAR_COLOR_LABELS[color]} aria-pressed={avatar.color === color} onClick={() => onChange({ ...avatar, color })}>
              <span className="block size-[18px] rounded-full" style={{ background: color }} />
            </button>
          </TooltipTrigger>
          <TooltipContent>{AVATAR_COLOR_LABELS[color]}</TooltipContent>
        </Tooltip>)}
        <label className="relative flex h-8 min-w-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-accent has-focus-visible:ring-2 has-focus-visible:ring-ring" title="Custom color">
          <span className="block size-[18px] rounded-full border border-border" style={{ background: avatar.color }} />
          <input type="color" className="absolute inset-0 size-full cursor-pointer opacity-0" aria-label="Custom color" value={avatar.color} onChange={(event) => onChange({ ...avatar, color: event.target.value })} />
        </label>
      </div>
    </fieldset> : null}
    {category === "shape" ? previews("Shape", "grid grid-cols-5 gap-1", "h-11 w-full", 30,
      AVATAR_SHAPES.map(({ id, label }) => ({ id, label, avatar: { ...avatar, shape: id }, pressed: avatar.shape === id }))) : null}
    {category === "expression" ? previews("Expression", "grid grid-cols-4 gap-1", "h-[46px] w-full", 38,
      AVATAR_EXPRESSIONS.map(({ id, label }) => ({ id, label, avatar: { ...avatar, expression: id }, pressed: avatar.expression === id }))) : null}
    {category === "motion" ? <div role="group" aria-label="Motion" className="flex flex-wrap gap-1">
      {AVATAR_MOTIONS.map((option) => <Button key={option.id} type="button" variant="ghost" size="sm" className="h-7" aria-pressed={avatar.motion === option.id} onClick={() => onChange({ ...avatar, motion: option.id })}>{option.label}</Button>)}
    </div> : null}
  </div>;
}
