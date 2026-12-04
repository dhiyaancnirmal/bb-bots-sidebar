import type { SVGProps } from "react";

// 24px lucide-style strokes, the set OpenBot's sidebar draws with.
function Icon({ children, ...props }: SVGProps<SVGSVGElement>) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>{children}</svg>;
}
export const ArchiveRestore = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><rect width="20" height="5" x="2" y="3" rx="1" /><path d="M4 8v11a2 2 0 0 0 2 2h2" /><path d="M20 8v11a2 2 0 0 1-2 2h-2" /><path d="m9 15 3-3 3 3" /><path d="M12 12v9" /></Icon>;
export const Plus = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M5 12h14M12 5v14" /></Icon>;
export const ChevronDown = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="m6 9 6 6 6-6" /></Icon>;
export const ChevronRight = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="m9 18 6-6-6-6" /></Icon>;
export const MessageCirclePlus = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" /><path d="M8 12h8M12 8v8" /></Icon>;
export const Clock3 = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><circle cx="12" cy="12" r="10" /><path d="M12 6v6h4" /></Icon>;
export const XMark = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M18 6 6 18M6 6l12 12" /></Icon>;
export const MessageCircleQuestionMark = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" /><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" /><path d="M12 17h.01" /></Icon>;
export const Split = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M16 3h5v5" /><path d="M8 3H3v5" /><path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3" /><path d="m15 9 6-6" /></Icon>;
export const Pencil = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M21.2 6.1 17.9 2.8a1.8 1.8 0 0 0-2.5 0L3 15.2V21h5.8L21.2 8.6a1.8 1.8 0 0 0 0-2.5Z" /></Icon>;
export const Check = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M20 6 9 17l-5-5" /></Icon>;
export const SlidersHorizontal = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4" /></Icon>;
export const ListPlus = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M11 12H3M16 6H3M16 18H3M18 9v6M21 12h-6" /></Icon>;
export const FolderPlus = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M12 10v6M9 13h6" /><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></Icon>;
