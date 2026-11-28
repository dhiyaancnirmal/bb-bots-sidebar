// Mosaic layout, ported from OpenBot's library-mosaic.ts: tiles are placed in the shortest of up to four columns.

const MOST_COLUMNS = 4;
const LEAST_TILE_WIDTH = 220;
const TILE_WIDTH = "--library-tile-width";
const TILE_X = "--library-tile-x";
const TILE_Y = "--library-tile-y";
const MOSAIC_HEIGHT = "--library-mosaic-height";

const pixels = (value: string) => Number.parseFloat(value) || 0;
export const columnCount = (width: number, gap: number) => Math.min(MOST_COLUMNS, Math.max(1, Math.floor((width + gap) / (LEAST_TILE_WIDTH + gap))));

function setPixels(element: HTMLElement, name: string, value: number): void {
  const next = `${value}px`;
  if (element.style.getPropertyValue(name) !== next) element.style.setProperty(name, next);
}
const tilesOf = (grid: HTMLElement) => [...grid.children].filter((child): child is HTMLElement => child instanceof HTMLElement);

function place(grid: HTMLElement): void {
  if (grid.dataset.layout !== "mosaic") return;
  const style = getComputedStyle(grid);
  const columnGap = pixels(style.columnGap);
  const rowGap = pixels(style.rowGap);
  const width = grid.clientWidth;
  const columns = columnCount(width, columnGap);
  const tileWidth = (width - (columns - 1) * columnGap) / columns;
  setPixels(grid, TILE_WIDTH, tileWidth);
  const tiles = tilesOf(grid);
  const heights = tiles.map((tile) => tile.getBoundingClientRect().height);
  const tops = Array.from({ length: columns }, () => 0);
  tiles.forEach((tile, index) => {
    const column = tops.indexOf(Math.min(...tops));
    const top = tops[column] ?? 0;
    setPixels(tile, TILE_X, column * (tileWidth + columnGap));
    setPixels(tile, TILE_Y, top);
    tops[column] = top + (heights[index] ?? 0) + rowGap;
  });
  setPixels(grid, MOSAIC_HEIGHT, Math.max(0, Math.max(...tops) - rowGap));
}

/** Lays out `grid` now and again whenever it, a tile or its child list changes. Returns a disposer. */
export function attachMosaic(grid: HTMLElement): () => void {
  const sized = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => place(grid));
  const changed = typeof MutationObserver === "undefined" ? undefined : new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) if (node instanceof HTMLElement) sized?.unobserve(node);
      for (const node of record.addedNodes) if (node instanceof HTMLElement) sized?.observe(node);
    }
    place(grid);
  });
  sized?.observe(grid);
  for (const tile of tilesOf(grid)) sized?.observe(tile);
  changed?.observe(grid, { childList: true, attributes: true, attributeFilter: ["data-layout"] });
  place(grid);
  return () => { sized?.disconnect(); changed?.disconnect(); };
}
