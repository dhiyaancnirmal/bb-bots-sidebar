// jsdom has no matchMedia; Thinking Orbs reads prefers-reduced-motion through it. Report "no preference, never changes".
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  window.matchMedia = (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }) as MediaQueryList;
}

// ...and IntersectionObserver, which it uses to pause off-screen orbs. Treat every orb as on screen.
if (typeof window !== "undefined" && typeof (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver !== "function") {
  class StubIntersectionObserver {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) { this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    unobserve() {} disconnect() {} takeRecords() { return []; }
  }
  (globalThis as { IntersectionObserver: unknown }).IntersectionObserver = StubIntersectionObserver;
}
