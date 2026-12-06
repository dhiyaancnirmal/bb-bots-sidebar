import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input autoComplete="off" {...props}
    className={cn("obf-input flex w-full rounded-md border border-input bg-transparent px-3 py-1 transition-colors duration-150 hover:duration-0 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50", "h-9 max-md:pointer-coarse:h-10", "text-sm max-md:pointer-coarse:text-base", className)} />;
}
