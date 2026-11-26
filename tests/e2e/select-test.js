// 번역본 글자 선택이 줄 단위로 이어지는지 (예전 번역본은 열 때 다시 그려지는지)
const { _electron: electron } = require('playwright-core');
const path = require('path');
const [project, dataDir, pdfPath] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
(async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir } });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await win.waitForSelector('#lib-table');
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  const until = async (fn, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await win.evaluate(fn)) return; await win.waitForTimeout(200); } throw new Error('timeout'); };
  await until(() => !!document.querySelector('#viewer-ko .page[data-page="2"]'));
  await win.evaluate(() => document.getElementById('viewer-ko').scrollTo(0, document.querySelector('#viewer-ko .page[data-page="2"]').offsetTop));
  await until(() => (document.querySelector('#viewer-ko .page[data-page="2"] .textLayer')?.textContent ?? '').length > 200);
  await win.waitForTimeout(800);
  const r = await win.evaluate(() => {
    const tl = document.querySelector('#viewer-ko .page[data-page="2"] .textLayer');
    const spans = [...tl.querySelectorAll('span')].filter((s) => /[가-힣]/.test(s.textContent));
    const avgLen = spans.reduce((n, s) => n + s.textContent.length, 0) / Math.max(1, spans.length);
    // 한 줄짜리 범위를 선택했을 때 사각형 수
    const sp = spans.find((s) => s.textContent.length > 30);
    const rg = document.createRange();
    rg.selectNodeContents(sp);
    const rects = [...rg.getClientRects()].filter((x) => x.width > 1);
    return { spans: spans.length, avgLen: Math.round(avgLen), sample: sp.textContent.slice(0, 60), rects: rects.length, hasSpaces: / /.test(sp.textContent) };
  });
  check('번역본 글자가 줄 단위 덩어리 (단어 단위 아님)', r.avgLen > 15 && r.hasSpaces, `한글 조각 ${r.spans}개, 평균 ${r.avgLen}자 · "${r.sample}"`);
  check('한 줄 선택이 끊기지 않음', r.rects <= 2, `선택 사각형 ${r.rects}개`);
  // 글자 층을 번역본과 같은 글꼴로 재면 늘이기 비율이 거의 1 → 드래그한 자리와 하이라이트 자리가 맞는다
  const sx = await win.evaluate(() => {
    const spans = [...document.querySelectorAll('#viewer-ko .page[data-page="2"] .textLayer span')].filter((s) => /[가-힣]/.test(s.textContent) && s.textContent.length > 10);
    const v = spans.map((s) => Number((s.style.transform.match(/scaleX\(([\d.]+)\)/) ?? [])[1] ?? 1));
    return { min: Math.min(...v), max: Math.max(...v), n: v.length };
  });
  check('번역본 글자 층이 실제 글자 폭과 맞음 (어긋남 3% 이내)', sx.n > 0 && sx.min > 0.97 && sx.max < 1.03, `늘이기 비율 ${sx.min.toFixed(3)}~${sx.max.toFixed(3)} (${sx.n}줄)`);
  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
})().catch((e) => { console.error(e); process.exit(2); });
