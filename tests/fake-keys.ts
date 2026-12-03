/**
 * A provider-shaped fixture built at runtime. The prefix and tail stay separate
 * literals in source, so GitHub secret scanning never sees a full key shape.
 */
export const fakeKey = (prefix: string, tail: string) => prefix + tail;
