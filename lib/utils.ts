import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** What a failure says, for the line under a form or the sidebar's alert. */
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
