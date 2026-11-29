import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  AVATAR_COLORS,
  AVATAR_COLOR_LABELS,
  AVATAR_EXPRESSIONS,
  AVATAR_MOTIONS,
  AVATAR_SHAPES,
  randomAvatar,
  type BotAvatar,
} from "../lib/appearance";
import { BotIcon } from "./bot-icon";

const CATEGORIES = [
  { id: "color", label: "Color" },
  { id: "shape", label: "Shape" },
  { id: "expression", label: "Expression" },
  { id: "motion", label: "Motion" },
] as const;

type Category = (typeof CATEGORIES)[number]["id"];

export function AvatarAppearance({ avatar, onChange, showRandomize = true }: { avatar: BotAvatar; onChange: (avatar: BotAvatar) => void; showRandomize?: boolean }) {
  const [category, setCategory] = useState<Category>("expression");
  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div role="group" aria-label="Appearance category" className="flex min-w-0 flex-wrap gap-1">
          {CATEGORIES.map((entry) => (
            <Button key={entry.id} type="button" variant="ghost" size="sm" className="h-7 px-2" aria-pressed={category === entry.id} onClick={() => setCategory(entry.id)}>
              {entry.label}
            </Button>
          ))}
        </div>
        {showRandomize ? <Button type="button" variant="outline" size="sm" className="h-7 shrink-0" onClick={() => onChange(randomAvatar())}>
          Randomize appearance
        </Button> : null}
      </div>
      {category === "color" ? (
        <fieldset>
          <legend className="mb-1.5 text-xs font-medium text-muted-foreground">Color</legend>
          <div className="grid grid-cols-9 gap-0.5">
            {AVATAR_COLORS.map((color) => (
              <Tooltip key={color}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="flex h-8 min-w-0 items-center justify-center rounded-md transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-muted aria-pressed:ring-1 aria-pressed:ring-foreground"
                    aria-label={AVATAR_COLOR_LABELS[color]}
                    aria-pressed={avatar.color === color}
                    onClick={() => onChange({ ...avatar, color })}
                  >
                    <span className="block size-[18px] rounded-full" style={{ background: color }} />
                  </button>
                </TooltipTrigger>
                <TooltipContent>{AVATAR_COLOR_LABELS[color]}</TooltipContent>
              </Tooltip>
            ))}
            <label className="relative flex h-8 min-w-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-accent has-focus-visible:ring-2 has-focus-visible:ring-ring" title="Custom color">
              <span className="block size-[18px] rounded-full border border-border" style={{ background: avatar.color }} />
              <input type="color" className="absolute inset-0 size-full cursor-pointer opacity-0" aria-label="Custom color" value={avatar.color} onChange={(event) => onChange({ ...avatar, color: event.target.value })} />
            </label>
          </div>
        </fieldset>
      ) : null}
      {category === "shape" ? (
        <div role="group" aria-label="Shape" className="grid grid-cols-5 gap-1">
          {AVATAR_SHAPES.map((option) => (
            <Tooltip key={option.id}>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon" className="h-11 w-full" aria-label={option.label} aria-pressed={avatar.shape === option.id} onClick={() => onChange({ ...avatar, shape: option.id })}>
                  <BotIcon avatar={{ ...avatar, shape: option.id, motion: "still" }} expressionLocked size={30} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{option.label}</TooltipContent>
            </Tooltip>
          ))}
        </div>
      ) : null}
      {category === "expression" ? (
        <div role="group" aria-label="Expression" className="grid grid-cols-4 gap-1">
          {AVATAR_EXPRESSIONS.map((option) => (
            <Tooltip key={option.id}>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon" className="h-[46px] w-full" aria-label={option.label} aria-pressed={avatar.expression === option.id} onClick={() => onChange({ ...avatar, expression: option.id })}>
                  <BotIcon avatar={{ ...avatar, expression: option.id, motion: "still" }} expressionLocked size={38} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{option.label}</TooltipContent>
            </Tooltip>
          ))}
        </div>
      ) : null}
      {category === "motion" ? (
        <div role="group" aria-label="Motion" className="flex flex-wrap gap-1">
          {AVATAR_MOTIONS.map((option) => (
            <Button key={option.id} type="button" variant="ghost" size="sm" className="h-7" aria-pressed={avatar.motion === option.id} onClick={() => onChange({ ...avatar, motion: option.id })}>
              {option.label}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
