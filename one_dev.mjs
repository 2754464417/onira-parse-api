import fs from 'fs';
import { repairJpeg } from '/home/user/Doubao/chats/38461896133227522/解析站全环境验证/onira-api/api/wm.js';
for (const p of process.argv.slice(2)) {
  const dbg = [];
  const r = await repairJpeg(fs.readFileSync(p), 0, { dbg, force: true });
  console.log(p.split('/').pop(), JSON.stringify(dbg).slice(0, 300));
}
