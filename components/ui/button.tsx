import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

const VARIANTS = {
  default: "bg-foreground text-background hover:bg-foreground/90",
  destructive: "bg-destructive text-destructive-foreground hover:bg-destructive/90",
  outline: "border border-input bg-transparent hover:bg-state-hover hover:text-foreground",
  secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80",
  ghost: "hover:bg-state-hover hover:text-foreground aria-pressed:bg-state-active aria-pressed:text-foreground aria-pressed:hover:bg-state-active data-[state=open]:bg-state-active data-[state=open]:text-foreground data-[state=open]:hover:bg-state-active",
};
const SIZES = { default: "h-9 px-4 py-2", sm: "h-8 rounded-md px-3 text-xs", icon: "h-9 w-9" };

export function Button({ className, variant = "default", size = "default", ...props }: Omit<ComponentProps<"button">, "title"> & { variant?: keyof typeof VARIANTS; size?: keyof typeof SIZES }) {
  return <button data-variant={variant} data-size={size} {...props}
    className={cn("obf-button inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors duration-150 hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0", VARIANTS[variant], SIZES[size], className)} />;
}
