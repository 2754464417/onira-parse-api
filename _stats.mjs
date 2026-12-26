import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const dir = process.argv[2];
const outs = [];
for (const f of fs.readdirSync(dir).filter((x) => /\.jpg$/i.test(x))) {
  try {
    const meta = await sharp(path.join(dir, f)).metadata();
    const { data } = await sharp(path.join(dir, f)).greyscale().raw().toBuffer({ resolveWithObject: true });
    const W = meta.width, H = meta.height;
    const y0 = Math.floor(H * 0.88);
    let s = 0, n = 0;
    for (let y = y0; y < H; y++) for (let x = 0; x < W; x += 3) { s += data[y * W + x]; n++; }
    outs.push({ f, W, H, ar: +(W / H).toFixed(2), meanB: +(s / n).toFixed(0) });
  } catch (e) { outs.push({ f, err: 1 }); }
}
fs.writeFileSync(path.join(dir, '_stats.json'), JSON.stringify(outs, null, 0));
console.log('n', outs.length);
