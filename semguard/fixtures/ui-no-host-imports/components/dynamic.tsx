export async function lazyRead() { return (await import("node:fs")).readFileSync; }
