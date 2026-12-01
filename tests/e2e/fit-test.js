// 폭 맞춤: 나란히 보기에서 선택한 쪽(원문/번역본)에 맞추는지
const { _electron: electron } = require('playwright-core');
const path = require('path');
const [project, dataDir, pdfPath] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
(async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [process.env.PAPER_READER_APP_DIR || project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir } });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await win.waitForSelector('#lib-table', { state: 'attached' });
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await win.evaluate(fn)) return; await win.waitForTimeout(200); } throw new Error('timeout'); };
  await until(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page').length > 0);
  await win.waitForTimeout(1500);
  if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');
  await win.click('.split-toggle [data-split=both]');
  await win.evaluate(() => { localStorage.setItem('reader.splitRatio', '0.3'); });
  // 경계를 30:70으로
  const hb = await win.locator('#split-handle').boundingBox();
  await win.mouse.move(hb.x + 3, hb.y + 100); await win.mouse.down(); await win.mouse.move(hb.x - 250, hb.y + 100, { steps: 4 }); await win.mouse.up();
  await win.waitForTimeout(600);
  const measure = () => win.evaluate(() => {
    const w = (id) => ({ box: document.getElementById(id).clientWidth, page: document.querySelector(`#${id} .page`).offsetWidth });
    return { l: w('viewer'), r: w('viewer-ko'), label: document.getElementById('zoom-label').textContent, activeKo: document.getElementById('viewer-ko').classList.contains('active-pane') };
  });
  // 오른쪽(번역본) 선택 → 폭 맞춤
  await win.mouse.click((await win.locator('#viewer-ko').boundingBox()).x + 30, hb.y + 200);
  await win.click('[data-cmd=zoom-fit]');
  await win.waitForTimeout(500);
  const m1 = await measure();
  check('번역본 쪽을 고르고 폭 맞춤 → 번역본이 창 폭에 맞음', m1.activeKo && Math.abs(m1.r.box - 48 - m1.r.page) < 6, JSON.stringify(m1));
  // 왼쪽(원문) 선택 → 폭 맞춤
  await win.mouse.click((await win.locator('#viewer').boundingBox()).x + 20, hb.y + 200);
  await win.click('[data-cmd=zoom-fit]');
  await win.waitForTimeout(500);
  const m2 = await measure();
  check('원문 쪽을 고르고 폭 맞춤 → 원문이 창 폭에 맞음', !m2.activeKo && Math.abs(m2.l.box - 48 - m2.l.page) < 6, JSON.stringify(m2));
  check('양쪽 배율은 같게 (스크롤 맞춤 유지)', m2.l.page === m2.r.page, `${m2.l.page} / ${m2.r.page}`);
  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
})().catch((e) => { console.error(e); process.exit(2); });
