// Bayer ordered-dither SVG tiles as CSS custom properties, for a light and a dark ink.
// usage: node gen-dither.mjs <lightInk> <darkInk> [cell=2]
const [,, light = '#111111', dark = '#ebe7da', cell = '2'] = process.argv;
const C = Number(cell);
const B = [[0,8,2,10],[12,4,14,6],[3,11,1,9],[15,7,13,5]];
const enc = s => 'url("data:image/svg+xml,' + s.replace(/"/g, "'").replace(/#/g, '%23').replace(/</g, '%3C').replace(/>/g, '%3E') + '")';
const px = (k, x0, y0, out) => { for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) if (B[y][x] < k) out.push([x0 + x, y0 + y]); };
const svg = (w, h, pts, col) => `<svg xmlns='http://www.w3.org/2000/svg' width='${w*C}' height='${h*C}' fill='${col}' shape-rendering='crispEdges'>` +
  pts.map(([x, y]) => `<rect x='${x*C}' y='${y*C}' width='${C}' height='${C}'/>`).join('') + `</svg>`;
function vars(col) {
  let o = '';
  for (const k of [1, 2, 4, 8]) { const p = []; px(k, 0, 0, p); o += `  --dz-d${k}: ${enc(svg(4, 4, p, col))};\n`; }
  // 17-step gradients, dense -> clear. y: top dense. x: left dense. Reverse variants have the dense end last.
  const g = (axis, rev) => { const p = []; for (let s = 0; s < 17; s++) { const k = rev ? s : 16 - s; px(k, axis === 'x' ? s*4 : 0, axis === 'y' ? s*4 : 0, p); } return svg(axis === 'x' ? 68 : 4, axis === 'y' ? 68 : 4, p, col); };
  o += `  --dz-gy: ${enc(g('y', false))};\n  --dz-gyr: ${enc(g('y', true))};\n  --dz-gx: ${enc(g('x', false))};\n  --dz-gxr: ${enc(g('x', true))};\n`;
  return o;
}
process.stdout.write(`:root, .light {\n${vars(light)}}\n.dark {\n${vars(dark)}}\n`);
