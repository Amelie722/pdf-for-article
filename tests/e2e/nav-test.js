// 이동 기록(뒤로·앞으로): 라이브러리 ↔ 문서, 쪽 번호 이동, 여러 논문 질문 표 → 근거 쪽 → 뒤로(표의 그 칸),
// 메모 모음 → 메모 위치 → 뒤로, Alt+← / Alt+→, 갈 곳이 없으면 버튼 흐림. Claude는 가짜 답.
// 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/nav-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
fs.mkdirSync(docs, { recursive: true });
const en = path.join(docs, 'deep.pdf');
const ko = path.join(docs, 'korean.pdf');
fs.copyFileSync(path.join(fixtures, 'nature14539.pdf'), en);
fs.copyFileSync(path.join(fixtures, '다운로드_123.pdf'), ko);

(async () => {
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: path.join(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1' },
  });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  const vis = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const b = w.getBounds();
    const onScreen = screen.getAllDisplays().some(({ bounds: s }) => b.x < s.x + s.width && b.x + b.width > s.x && b.y < s.y + s.height && b.y + b.height > s.y);
    return { onScreen, opacity: w.getOpacity(), focusable: w.isFocusable() };
  });
  const hidden = !vis.onScreen && vis.opacity === 0 && !vis.focusable;
  check('시험 창이 화면에 안 보이고 포커스를 받지 않음', hidden, JSON.stringify(vis));
  if (!hidden) {
    await app.close();
    process.exit(1);
  }
  await win.waitForSelector('#lib-table', { state: 'attached' });
  const until = async (fn, arg, tries = 100) => {
    for (let k = 0; k < tries; k++) {
      if (await win.evaluate(fn, arg)) return true;
      await win.waitForTimeout(150);
    }
    return false;
  };
  const send = (ch, arg) => app.evaluate(({ BrowserWindow }, [c, x]) => BrowserWindow.getAllWindows()[0].webContents.send(c, x), [ch, arg]);
  const page = () => win.inputValue('#page-input');
  const view = () => win.evaluate(() => document.body.dataset.view);
  const closePaperDialog = async () => {
    await win.waitForTimeout(800);
    if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');
  };

  const ids = await win.evaluate(async (list) => {
    const out = [];
    for (const [p, title] of list) {
      const { doc } = await window.api.openPath(p);
      await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title, authors: [{ family: 'Kim', given: 'A' }], year: 2024 });
      out.push(doc.id);
    }
    window.dispatchEvent(new CustomEvent('app:command', { detail: 'markdown-run' }));
    return out;
  }, [[en, 'Deep learning'], [ko, '한글 논문']]);
  await until(async () => (await window.api.markdownPending()).length === 0);
  await win.evaluate(() => localStorage.setItem('library.view', 'list'));
  await send('menu:command', 'home');
  await win.waitForSelector(`#lib-table tr[data-id="${ids[0]}"]`);
  await win.click('[data-view-mode=list]');
  check('처음에는 뒤로·앞으로 흐림', (await win.isDisabled('[data-nav=back]')) && (await win.isDisabled('[data-nav=forward]')));

  // ---- 라이브러리 → 문서, 쪽 번호 이동 → 뒤로·앞으로 ----
  await win.locator(`#lib-table tr[data-id="${ids[0]}"] .title`).dblclick();
  await until(() => document.body.dataset.view === 'reader');
  await closePaperDialog();
  await win.click('#page-input');
  await win.keyboard.type('4');
  await win.keyboard.press('Enter');
  await win.waitForTimeout(600);
  check('쪽 번호로 4쪽 이동', (await page()) === '4');
  await win.click('[data-nav=back]');
  await win.waitForTimeout(800);
  check('뒤로: 이동 전 쪽(1쪽)으로', (await page()) === '1' && (await view()) === 'reader', await page());
  await win.click('[data-nav=forward]');
  await win.waitForTimeout(800);
  check('앞으로: 다시 4쪽', (await page()) === '4', await page());
  await win.click('[data-nav=back]');
  await win.waitForTimeout(500);
  await win.click('[data-nav=back]');
  await until(() => document.body.dataset.view === 'home');
  check('뒤로 한 번 더: 라이브러리', (await view()) === 'home');
  check('맨 처음이면 뒤로 버튼 흐림', await win.isDisabled('[data-nav=back]'));

  // ---- 여러 논문 질문 표 → 근거 쪽 → 뒤로(그 표의 그 칸) ----
  await win.click(`#lib-table tr[data-id="${ids[0]}"] .title`);
  await win.click(`#lib-table tr[data-id="${ids[1]}"] .title`, { modifiers: ['Control'] });
  await win.click('#lib-compare');
  await win.waitForSelector('#compare:not([hidden])');
  await win.fill('#compare [name=q]', '연구 대상은?');
  await win.press('#compare [name=q]', 'Enter');
  await win.waitForSelector('#app-dialog[open]');
  await win.click('#app-dialog button[value=ok]');
  await until(() => document.querySelectorAll('#compare .page-link[data-doc]').length >= 2);
  const link = win.locator('#compare .page-link[data-doc]').nth(1);
  const cell = await link.evaluate((a) => a.closest('td').dataset.cell);
  await link.click();
  await until(() => document.body.dataset.view === 'reader');
  await closePaperDialog();
  check('근거 쪽을 누르면 논문이 열림', (await view()) === 'reader' && (await win.isHidden('#compare')));
  await win.click('[data-nav=back]');
  await win.waitForSelector('#compare:not([hidden])', { timeout: 8000 }).catch(() => {});
  const flashed = await win.evaluate((c) => document.querySelector(`#compare td[data-cell="${c}"]`)?.classList.contains('flash'), cell);
  check('뒤로: 그 질문 표로, 근거를 눌렀던 칸 표시', (await win.isVisible('#compare')) && flashed);
  await win.keyboard.press('Alt+ArrowRight');
  await until(() => document.body.dataset.view === 'reader' && document.querySelector('#compare').hidden);
  check('Alt+→: 다시 그 논문', (await view()) === 'reader');
  await win.keyboard.press('Alt+ArrowLeft');
  await win.waitForSelector('#compare:not([hidden])', { timeout: 8000 }).catch(() => {});
  check('Alt+←: 다시 표', await win.isVisible('#compare'));
  await win.click('#compare [data-act=close]');

  // ---- 메모 모음 → 메모 위치 → 뒤로(메모 모음) ----
  await win.evaluate((id) => window.api.addAnnotation({ docId: id, page: 3, kind: 'note', color: '#ffd54f', text: '셋째 쪽 문장', note: '메모', rects: [{ x: 0.1, y: 0.3, w: 0.3, h: 0.02 }] }), ids[0]);
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'collection' })));
  await win.waitForSelector('#collection:not([hidden]) .card');
  await win.click('#collection .card');
  await until(() => document.body.dataset.view === 'reader');
  await win.waitForTimeout(800);
  check('메모 모음에서 메모를 누르면 그 쪽(3쪽)', (await page()) === '3', await page());
  await win.click('[data-nav=back]', { timeout: 5000 });
  await win.waitForSelector('#collection:not([hidden])', { timeout: 8000 }).catch(() => {});
  check('뒤로: 메모 모음으로', await win.isVisible('#collection'));

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
