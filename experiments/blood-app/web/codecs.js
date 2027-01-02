// A debug overlay that outlines what each codec painted. It has a canvas of
// its own: scroll copies and the tile cache read #screen back, so a box
// drawn there would become part of the picture. Nothing here may throw,
// since wasm calls it.
const KINDS = [['H.264','34,197,94'],['VP8','6,182,212'],['Moving WebP','249,115,22'],['JPEG, refine, lossless','59,130,246']];
const TTL = 500, MOST = 2048;
const marks = new Map();
let screen, layer, ctx, legend, raf = 0, view = [0,0,0,0];

/// Where #screen sits on the stage, in CSS pixels.
export function place(...at) { view = at; }

export function codecs(canvas,on) {
  if (on === !!layer) return;
  if (!on) {
    cancelAnimationFrame(raf); raf = 0;
    marks.clear(); layer.remove(); legend.remove();
    layer = ctx = legend = null;
    return;
  }
  screen = canvas;
  layer = document.createElement('canvas');
  layer.id = 'codecs';
  ctx = layer.getContext('2d');
  legend = document.createElement('div');
  legend.id = 'codec-legend';
  for (const [name,rgb] of KINDS) {
    const item = document.createElement('span');
    item.style.setProperty('--codec','rgb('+rgb+')');
    item.textContent = name;
    legend.append(item);
  }
  // Under the pointer.
  screen.after(layer,legend);
}

export function mark(x,y,w,h,kind) {
  if (!ctx) return;
  // Painting a region again renews its box. Insertion order is age order.
  const key = kind+','+x+','+y+','+w+','+h, W = screen.width, H = screen.height;
  marks.delete(key);
  if (marks.size >= MOST) marks.delete(marks.keys().next().value);
  marks.set(key,{x:x/W,y:y/H,r:(x+w)/W,b:(y+h)/H,kind,at:performance.now()});
  raf ||= requestAnimationFrame(draw);
}

// The canvas covers the stage, not the zoomed picture, so lines stay one
// width at any zoom and its size stays bounded.
function draw() {
  raf = 0;
  const now = performance.now(), dpr = devicePixelRatio, stage = screen.parentNode;
  const W = Math.round(stage.clientWidth*dpr), H = Math.round(stage.clientHeight*dpr);
  if (layer.width !== W) layer.width = W;
  if (layer.height !== H) layer.height = H;
  ctx.clearRect(0,0,W,H);
  const [left,top,width,height] = view, line = Math.max(1,Math.round(2*dpr));
  ctx.lineWidth = line;
  for (const [key,m] of marks) {
    const fade = 1-(now-m.at)/TTL;
    if (fade <= 0) { marks.delete(key); continue; }
    const x = Math.round((left+m.x*width)*dpr), y = Math.round((top+m.y*height)*dpr);
    const w = Math.round((left+m.r*width)*dpr)-x, h = Math.round((top+m.b*height)*dpr)-y;
    // The newest paint owns its pixels, so tints never add up.
    ctx.clearRect(x,y,w,h);
    const rgb = KINDS[m.kind][1];
    ctx.fillStyle = 'rgba('+rgb+','+.14*fade+')';
    ctx.fillRect(x,y,w,h);
    ctx.strokeStyle = 'rgba('+rgb+','+.9*fade+')';
    if (w > line && h > line) ctx.strokeRect(x+line/2,y+line/2,w-line,h-line);
  }
  if (marks.size) raf = requestAnimationFrame(draw);
}
