import * as React from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { usePortalScopeProps } from "@/lib/portal-scope";

// OpenBot's primitives as plain elements carrying OpenBot's class names, so its CSS applies unchanged.

export type ButtonVariant = "default" | "outline" | "secondary" | "ghost" | "destructive" | "destructive-ghost" | "link";
export type ButtonSize = "xs" | "sm" | "default" | "lg" | "icon-xs" | "icon-sm" | "icon" | "icon-lg";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export function buttonClass(variant: ButtonVariant = "default", size: ButtonSize = "default", extra?: string): string {
  const icon = size.startsWith("icon") ? " ui-icon-button" : "";
  return `ui-button ui-button-variant-${variant} ui-button-size-${size}${icon}${extra ? ` ${extra}` : ""}`;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant, size, className, type = "button", ...rest }, ref) {
  return <button ref={ref} type={type} className={buttonClass(variant, size, className)} {...rest} />;
});

export function Skeleton({ className }: { className?: string }) {
  return <div className={`ui-skeleton${className ? ` ${className}` : ""}`} />;
}

type Scheme = "dark" | "light";
export const SchemeContext = React.createContext<Scheme>("dark");

/** A portaled menu surface. It carries the plugin root and the color scheme so scoped CSS and tokens reach it. */
export const MenuContent = React.forwardRef<HTMLDivElement, DropdownMenu.DropdownMenuContentProps>(function MenuContent({ className, sideOffset = 4, ...rest }, ref) {
  const scope = usePortalScopeProps();
  const scheme = React.useContext(SchemeContext);
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        ref={ref}
        {...scope}
        data-scheme={scheme}
        sideOffset={sideOffset}
        className={`library-root library-menu ui-action-menu${className ? ` ${className}` : ""}`}
        {...rest}
      />
    </DropdownMenu.Portal>
  );
});

export const MenuItem = DropdownMenu.Item;
export const MenuRoot = DropdownMenu.Root;
export const MenuTrigger = DropdownMenu.Trigger;
export const MenuSeparator = DropdownMenu.Separator;
