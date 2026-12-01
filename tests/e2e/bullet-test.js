// 번역본에 \uFFFD(깨진 글머리표)가 남지 않는지
const { _electron: electron } = require('playwright-core');
const path = require('path');
const [project, dataDir, pdfPath] = process.argv.slice(2);
(async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir } });
  const win = await app.firstWindow();
  await win.waitForSelector('#lib-table', { state: 'attached' });
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  const until = async (fn, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await win.evaluate(fn)) return; await win.waitForTimeout(200); } throw new Error('timeout'); };
  await until(() => document.querySelectorAll('#viewer-ko .page').length >= 3);
  const out = [];
  for (const pg of [1, 2, 3]) {
    await win.evaluate((pg) => document.getElementById('viewer-ko').scrollTo(0, document.querySelector(`#viewer-ko .page[data-page="${pg}"]`).offsetTop), pg);
    await until((pg) => (document.querySelector(`#viewer-ko .page[data-page="${pg}"] .textLayer`)?.textContent ?? '').length > 100, 15000).catch(() => {});
    await win.waitForTimeout(500);
    out.push(await win.evaluate((pg) => [...document.querySelectorAll(`#viewer-ko .page[data-page="${pg}"] .textLayer span:not(.covered-orig)`)].map((x) => x.textContent).join(' '), pg));
  }
  const all = out.join('\n');
  const bad = (all.match(/[\uFFFD\uE000-\uF8FF]/g) ?? []).length;
  const bullets = (all.match(/•/g) ?? []).length;
  const sample = all.split(/(?=•)/).slice(1, 3).map((x) => x.slice(0, 50)).join(' | ');
  console.log(bad === 0 && bullets > 0 ? 'PASS' : 'FAIL', '번역본 글머리표가 \uFFFD가 아닌 •로', `\uFFFD ${bad}개, • ${bullets}개 · ${sample}`);
  const BAD = new RegExp('[' + String.fromCharCode(0xFFFD) + String.fromCharCode(0xE000) + '-' + String.fromCharCode(0xF8FF) + ']', 'g');
  const ctx = [];
  out.forEach((t, i) => { let m; BAD.lastIndex = 0; while ((m = BAD.exec(t)) && ctx.length < 12) ctx.push('p' + (i + 1) + ': ...' + t.slice(Math.max(0, m.index - 25), m.index + 25).split(String.fromCharCode(10)).join(' ') + '...'); });
  console.log(ctx.join(String.fromCharCode(10)));
  await app.close();
})().catch((e) => { console.error(e); process.exit(2); });
