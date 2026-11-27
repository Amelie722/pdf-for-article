// 앱 아이콘 만들기: build/icon.svg → build/icon.png(256) + build/icon.ico(16·24·32·48·64·128·256)
// 실행: node_modules\electron\dist\electron.exe tools/make-icon.cjs
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(root, 'build', 'icon.svg'), 'utf8');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

/** PNG 여러 장을 ICO 하나로 (Windows Vista 이후는 ICO 안의 PNG를 그대로 읽는다) */
function toIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  const entries = [];
  let offset = 6 + 16 * pngs.length;
  for (const { size, data } of pngs) {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt8(0, 2);
    e.writeUInt8(0, 3);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)]);
}

app.whenReady().then(async () => {
  // 크게 한 번 그린 뒤 작은 크기로 줄인다 (작은 창은 만들 수 없는 크기가 있다)
  const BIG = 512;
  const win = new BrowserWindow({ width: BIG, height: BIG, show: false, frame: false, transparent: true, backgroundColor: '#00000000', useContentSize: true, webPreferences: { offscreen: true } });
  const html = `<html><body style="margin:0;background:transparent;overflow:hidden">${svg.replace('<svg ', `<svg width="${BIG}" height="${BIG}" `)}</body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 500));
  const big = await win.webContents.capturePage({ x: 0, y: 0, width: BIG, height: BIG });
  win.destroy();
  const pngs = SIZES.map((size) => ({ size, data: big.resize({ width: size, height: size, quality: 'best' }).toPNG() }));
  fs.writeFileSync(path.join(root, 'build', 'icon.png'), pngs[pngs.length - 1].data);
  fs.writeFileSync(path.join(root, 'build', 'icon.ico'), toIco(pngs));
  console.log('아이콘을 만들었습니다:', SIZES.join(', '));
  app.quit();
});
