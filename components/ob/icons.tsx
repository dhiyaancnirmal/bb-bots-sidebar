import type { SVGProps } from "react";

// 24px lucide-style strokes, the set OpenBot's sidebar draws with.
function Icon({ children, ...props }: SVGProps<SVGSVGElement>) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>{children}</svg>;
}
export const Plus = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M5 12h14M12 5v14" /></Icon>;
export const ChevronDown = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="m6 9 6 6 6-6" /></Icon>;
export const ChevronRight = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="m9 18 6-6-6-6" /></Icon>;
export const MessageCirclePlus = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" /><path d="M8 12h8M12 8v8" /></Icon>;
export const Clock3 = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><circle cx="12" cy="12" r="10" /><path d="M12 6v6h4" /></Icon>;
export const XMark = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M18 6 6 18M6 6l12 12" /></Icon>;
export const Bell = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0" /></Icon>;
export const Pencil = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M21.2 6.1 17.9 2.8a1.8 1.8 0 0 0-2.5 0L3 15.2V21h5.8L21.2 8.6a1.8 1.8 0 0 0 0-2.5Z" /></Icon>;
