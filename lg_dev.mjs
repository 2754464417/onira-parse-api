import fs from 'fs';
import sharp from 'sharp';
import { matchLogo, logoBox, inkStrip } from './api/wm.js';
for (const p of process.argv.slice(2)) {
  const { data, info } = await sharp(fs.readFileSync(p)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  const px = new Uint8Array(data);
  const t0 = Date.now();
  const strip = inkStrip(px, W, H, Math.floor(H * 0.80));
  const lg = matchLogo(strip);
  const bx = lg ? logoBox(strip, lg) : null;
  console.log(p.split('/').pop(), W + 'x' + H, lg ? `score ${lg.score.toFixed(1)} cov ${lg.cover.toFixed(2)} hs ${lg.hs} at ${lg.x0},${lg.y0} wh ${lg.w}x${lg.h}` : 'NO MATCH', bx ? `run ${bx.runW} ok ${bx.okRun}` : '', (Date.now() - t0) + 'ms');
}
