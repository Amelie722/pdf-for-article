// 문서 닫기: 번역본(글자 조각이 많은 쪽)을 연 채 라이브러리로 가도 문서가 끝까지 닫히는지
// 예전 문제: 번역본 글자 층을 만들 때 글자 흐름(stream)을 만들어 놓고 읽지 않아,
//   PDF 작업자가 그 흐름을 기다리느라 문서 닫기가 끝나지 않았다 → 라이브러리 버튼을 눌러도 화면이 안 바뀜.
//   한 쪽의 글자 조각이 100개(흐름이 한 번에 보내는 양)를 넘을 때만 생겨서 짧은 시험 문서로는 안 보였다.
const { _electron: electron } = require('playwright-core');
const path = require('path');
const [project, dataDir, pdfPath] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
(async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [process.env.PAPER_READER_APP_DIR || project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir, PAPER_READER_FAKE_TRANSLATE: '1' } });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  win.on('console', (m) => m.type() === 'error' && console.log('[renderer!]', m.text().slice(0, 200)));
  await win.waitForSelector('#lib-table', { state: 'attached' });
  const until = async (fn, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await win.evaluate(fn)) return true; await win.waitForTimeout(150); } return false; };
  const open = () => app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  const closeDialog = async () => { if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]'); };

  await open();
  await until(() => document.body.dataset.view === 'reader');
  await win.waitForTimeout(1500);
  await closeDialog();
  await win.click('#btn-translate');
  await win.check('#translate-dialog [name=reviewFirst]'); // 용어집을 확인하는 흐름
  await win.click('#translate-dialog [data-act=prepare]');
  await until(() => !!document.querySelector('#translate-dialog [name=glossary]'));
  await win.click('#translate-dialog [data-act=start]');
  await until(() => /✓/.test(document.getElementById('btn-translate').textContent), 120000);
  await win.keyboard.press('Escape');
  await until(() => (document.querySelector('#viewer-ko .page[data-page="1"] .textLayer')?.children.length ?? 0) > 100);
  const items = await win.evaluate(() => document.querySelector('#viewer-ko .page[data-page="1"] .textLayer')?.children.length ?? 0);
  if (items <= 100) console.log('상태', await win.evaluate(() => JSON.stringify({ split: document.body.dataset.split, ko: document.querySelectorAll('#viewer-ko .page').length, btn: document.getElementById('btn-translate').textContent, tl: [...document.querySelectorAll('#viewer-ko .textLayer')].map((t) => t.children.length) })));
  check('번역본 1쪽 글자 조각이 100개 넘음 (시험 조건)', items > 100, `${items}개`);
  await win.waitForTimeout(2500); // 번역이 끝난 직후 다른 쪽 그리기가 끝나도록

  // 원문·번역본 PDF가 실제로 닫히는지: 닫힌 뒤에만 다시 열기가 끝까지 된다.
  // 라이브러리 → 다시 열기를 세 번 되풀이하며 매번 원문·번역본이 모두 나오는지 본다.
  for (let round = 1; round <= 3; round++) {
    await closeDialog();
    // 앱 안에서 직접 잰다: 버튼을 누른 순간부터 다음 화면 그리기까지
    const ms = await win.evaluate(async () => {
      const t = performance.now();
      document.querySelector('[data-cmd=home]').click();
      await new Promise((r) => requestAnimationFrame(() => r()));
      return document.body.dataset.view === 'home' ? Math.round(performance.now() - t) : 99999;
    });
    const home = await until(() => document.body.dataset.view === 'home', 5000);
    await open();
    const back = await until(() => document.body.dataset.view === 'reader' && document.querySelectorAll('#viewer .page').length > 0 && (document.querySelector('#viewer-ko .page[data-page="1"] .textLayer')?.children.length ?? 0) > 100, 20000);
    check(`${round}번째: 라이브러리로 감(${ms}ms) → 다시 열면 원문·번역본 모두 나옴`, home && ms < 500 && back);
    await win.waitForTimeout(1500);
  }
  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
