// 去水印 + 残留质检：node qa_dev.mjs <src> <out> [limit] [start]
import sharp from 'sharp';
import fs from 'fs';
import path from 'path';
import { repairJpeg } from './api/wm.js';
import { findLogo } from './ld_dev.mjs';

const src = process.argv[2], out = process.argv[3];
const limit = Number(process.argv[4] || 0), start = Number(process.argv[5] || 0);
fs.mkdirSync(out, { recursive: true });

async function gray(buf) {
  const { data, info } = await sharp(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  const L = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) L[i] = data[i];
  return { L, W: info.width, H: info.height };
}

let files = fs.readdirSync(src).filter((f) => /\.jpe?g$/i.test(f)).sort();
if (limit) files = files.slice(start, start + limit);
const rows = [];
for (const f of files) {
  const p = path.join(src, f);
  const buf = fs.readFileSync(p);
  try {
    const { L, W, H } = await gray(buf);
    const a = findLogo(L, W, H);
    const t0 = Date.now();
    const dbg = [];
    const r = await repairJpeg(buf, 0, { dbg, force: true });
    const ms = Date.now() - t0;
    fs.writeFileSync(path.join(out, f), r.buf);
    const g2 = await gray(r.buf);
    const b = findLogo(g2.L, g2.W, g2.H);
    rows.push({ f, W, H, pre: +a.score.toFixed(1), post: +b.score.toFixed(1), ms, mode: (dbg.find((d) => d.mode && !d.yTop && !d.forced && !d.fallback) || {}).mode || (dbg.find((d) => d.mode) || {}).mode || '?', marked: (dbg.filter((d) => d.marked).pop() || {}).marked || 0 });
    console.log(`${f}\t${W}x${H}\tpre ${a.score.toFixed(1)}\tpost ${b.score.toFixed(1)}\t${ms}ms\t${rows[rows.length - 1].mode}:${rows[rows.length - 1].marked}`);
  } catch (e) {
    console.log(f, 'ERR', e.message);
  }
}
fs.writeFileSync(path.join(out, '_qa.json'), JSON.stringify(rows, null, 1));
const bad = rows.filter((r) => r.post > 14).sort((a, b) => b.post - a.post);
console.log('N', rows.length, 'residual>14:', bad.length);
console.log(bad.slice(0, 15).map((r) => `${r.f} pre${r.pre} post${r.post} ${r.mode}:${r.marked}`).join('\n'));
console.log('pre 分布 min/中位/max', Math.min(...rows.map((r) => r.pre)), rows.map((r) => r.pre).sort((a, b) => a - b)[rows.length >> 1], Math.max(...rows.map((r) => r.pre)));
