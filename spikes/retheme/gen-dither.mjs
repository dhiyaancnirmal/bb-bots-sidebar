// Generates Bayer-dither SVG data URIs as CSS custom properties.
// usage: node gen-dither.mjs '#101010' light  -> prints CSS vars (--dz-d0..d16 flat tiles, --dz-grad vertical gradient)
const [,, color = '#000', cell = '2'] = process.argv;
const C = Number(cell);
const B = [[0,8,2,10],[12,4,14,6],[3,11,1,9],[15,7,13,5]];
const enc = s => 'url("data:image/svg+xml,' + s.replace(/"/g, "'").replace(/#/g,'%23').replace(/</g,'%3C').replace(/>/g,'%3E') + '")';
const rects = (k, y0 = 0) => { let r = ''; for (let y=0;y<4;y++) for (let x=0;x<4;x++) if (B[y][x] < k) r += `<rect x='${x*C}' y='${(y+y0)*C}' width='${C}' height='${C}'/>`; return r; };
const tile = k => `<svg xmlns='http://www.w3.org/2000/svg' width='${4*C}' height='${4*C}' fill='${color}' shape-rendering='crispEdges'>${rects(k)}</svg>`;
let out = '';
for (const k of [1,2,3,4,6,8,12]) out += `  --dz-d${k}: ${enc(tile(k))};\n`;
// vertical gradient strip, 17 steps ink->clear, 4 cells tall each
let g = '';
for (let k = 0; k <= 16; k++) g += `<g fill='${color}'>${rects(16-k, k*4)}</g>`;
const grad = `<svg xmlns='http://www.w3.org/2000/svg' width='${4*C}' height='${17*4*C}' shape-rendering='crispEdges'>${g}</svg>`;
out += `  --dz-grad: ${enc(grad)};\n`;
process.stdout.write(out);
