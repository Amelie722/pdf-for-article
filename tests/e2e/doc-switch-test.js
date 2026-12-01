// 논문을 바꿔도 섞이지 않는지: 번역 창·버튼·용어집·번역본, 서지 창, 질문 패널. 분석 중에 논문을 바꿔도 이어지는지,
// 실패하면 이유·알림·라이브러리 표시가 나오는지, 빈 번역본이 "번역됨"이 되지 않는지.
// 번역은 가짜, 질문은 main의 처리기를 가짜로 바꾼 뒤에만 보낸다(실제 Claude 호출 없음). Windows 알림은 띄우지 않고 기록만.
// 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/doc-switch-test.js <프로젝트> <작업 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { _electron: electron } = require('playwright-core');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const [project, work] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
const data = path.join(work, 'data');
fs.mkdirSync(docs, { recursive: true });
const file = (n) => path.join(docs, n);

async function makePdf(name, pages, word) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.TimesRoman);
  for (let i = 1; i <= pages; i++) {
    const p = d.addPage([595, 842]);
    for (let k = 0; k < 6; k++)
      for (let l = 0; l < 4; l++) p.drawText(`${word} study ${k + 1} on page ${i} explains how students learn with models, part ${l + 1}.`, { x: 60, y: 780 - k * 100 - l * 15, size: 11, font });
  }
  fs.writeFileSync(file(`${name}.pdf`), await d.save());
}

(async () => {
  await makePdf('long', 60, 'Alpha');
  await makePdf('short', 3, 'Beta');
  await makePdf('third', 2, 'Gamma');
  await makePdf('gfail', 2, 'FAKEGLOSSARYFAIL');
  await makePdf('pfail', 2, 'FAKEPAGEFAIL');
  await makePdf('empty', 4, 'FAKEEMPTY');
  await makePdf('missing', 2, 'Delta');
  const s = await PDFDocument.create();
  s.addPage([595, 842]).drawRectangle({ x: 60, y: 400, width: 300, height: 200, color: rgb(0.6, 0.6, 0.6) });
  fs.writeFileSync(file('scan.pdf'), await s.save());

  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: data, PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_FAKE_TRANSLATE: '1' },
  });
  const win = await app.firstWindow();
  win.setDefaultTimeout(15000);
  win.on('pageerror', (e) => check('화면 오류 없음', false, e.message));
  const vis = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const b = w.getBounds();
    const onScreen = screen.getAllDisplays().some(({ bounds: x }) => b.x < x.x + x.width && b.x + b.width > x.x && b.y < x.y + x.height && b.y + b.height > x.y);
    return { onScreen, opacity: w.getOpacity(), focused: w.isFocused(), focusable: w.isFocusable() };
  });
  const hidden = !vis.onScreen && vis.opacity === 0 && !vis.focused && !vis.focusable;
  check('시험 창이 화면에 안 보이고 포커스를 받지 않음', hidden, JSON.stringify(vis));
  if (!hidden) {
    await app.close();
    process.exit(1);
  }
  await win.waitForSelector('#lib-table', { state: 'attached' });
  const until = async (fn, arg, ms = 30000) => {
    for (const end = Date.now() + ms; Date.now() < end; await win.waitForTimeout(60)) if (await win.evaluate(fn, arg)) return true;
    return false;
  };
  const send = (ch, arg) => app.evaluate(({ BrowserWindow }, [c, x]) => BrowserWindow.getAllWindows()[0].webContents.send(c, x), [ch, arg]);
  const titleIs = (n) => until((x) => document.getElementById('doc-title').textContent === x, n);
  /** 라이브러리를 거치지 않고 바로 다른 논문으로 */
  const go = async (n) => {
    await send('documents:open-path-event', file(`${n}.pdf`));
    if (!(await titleIs(`${n}.pdf`))) throw new Error(`열리지 않음: ${n}`);
  };
  const home = async () => {
    await send('menu:command', 'home');
    await until(() => document.body.dataset.view === 'home');
  };
  const info = (id) => win.evaluate((x) => window.api.translationInfo(x), id);
  const label = () => win.textContent('#btn-translate .lbl');
  const labelIs = (re, ms) => until((r) => new RegExp(r).test(document.querySelector('#btn-translate .lbl').textContent), re.source, ms);
  const tag = (id) => win.evaluate((x) => document.querySelector(`#lib-table tr[data-id="${x}"] .tr-cell`)?.textContent.trim() ?? '(줄 없음)', id);
  const tagIs = (id, re, ms = 8000) => until(([x, r]) => new RegExp(r).test(document.querySelector(`#lib-table tr[data-id="${x}"] .tr-cell`)?.textContent.trim() ?? ''), [id, re.source], ms);
  const toastIs = (re, ms = 20000) => until((r) => [...document.querySelectorAll('.toast')].some((t) => new RegExp(r).test(t.textContent)), re.source, ms);
  const clearToasts = () => win.evaluate(() => document.querySelectorAll('.toast .toast-x').forEach((x) => x.click()));
  const noted = () => app.evaluate(() => globalThis.testNotifications.map((n) => `${n.title} | ${n.body}`));
  const prepare = async () => {
    await labelIs(/번역본 만들기/);
    await win.click('#btn-translate');
    await win.check('#translate-dialog[open] [name=reviewFirst]'); // 용어집을 확인하는 흐름
    await win.click('#translate-dialog[open] [data-act=prepare]');
  };
  const dlgOpen = (id) => win.evaluate((x) => document.getElementById(x).open, id);

  const names = ['long', 'short', 'third', 'gfail', 'pfail', 'empty', 'missing', 'scan'];
  const ids = await win.evaluate(async (list) => {
    const out = {};
    for (const [k, p] of list) {
      const { doc } = await window.api.openPath(p);
      await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title: `${k} paper`, authors: [{ family: k, given: 'A' }], year: 2024, journal: 'Journal of Tests' });
      out[k] = doc.id;
    }
    window.dispatchEvent(new CustomEvent('app:command', { detail: 'markdown-run' }));
    return out;
  }, names.map((n) => [n, file(`${n}.pdf`)]));
  await until(async () => (await window.api.markdownPending()).length === 0);
  await home();
  await win.click('[data-view-mode=list]');

  // ---- 1. 분석 중에 다른 논문으로 바꾸기 ----
  await go('long');
  await prepare();
  const began = await labelIs(/분석 중/, 5000);
  await go('short');
  const midway = (await info(ids.long)).status;
  check('분석이 끝나기 전에 다른 논문으로 바꿈 (시험 조건)', began && midway === 'none', midway);
  check('논문을 바꾸면 앞 논문의 번역 창이 닫힘', await until(() => !document.getElementById('translate-dialog').open));
  check('새 논문의 버튼은 자기 상태 "번역본 만들기"', await labelIs(/^번역본 만들기$/), await label());
  await win.click('#btn-translate');
  await win.waitForSelector('#translate-dialog[open] [data-act=prepare]');
  const other = [];
  let sameBody = true;
  for (const end = Date.now() + 60000; Date.now() < end; await win.waitForTimeout(80)) {
    sameBody = sameBody && (await win.evaluate(() => !!document.querySelector('#translate-dialog[open] [data-act=prepare]') && !document.querySelector('#translate-dialog .gl-table')));
    const l = await label();
    if (other[other.length - 1] !== l) other.push(l);
    if ((await info(ids.long)).status === 'review') break;
  }
  await win.waitForTimeout(500);
  check('다른 논문을 보는 동안 분석과 용어집 만들기가 끝까지 이어짐', (await info(ids.long)).status === 'review', (await info(ids.long)).status);
  check('그동안 새 논문의 번역 창·버튼에 앞 논문의 것이 나오지 않음', sameBody && other.join() === '번역본 만들기' && (await win.evaluate(() => !document.querySelector('#translate-dialog .gl-table'))), other.join(' → '));
  check('새 논문에는 번역 기록이 생기지 않음', (await info(ids.short)).status === 'none');
  check('용어집이 다 되면 어느 논문인지 알림', await toastIs(/용어집을 확인해 주세요.*long\.pdf/));
  check('Windows 알림도 요청함 (시험에서는 기록만)', (await noted()).some((n) => n.includes('용어집을 확인해 주세요') && n.includes('long.pdf')));
  await win.screenshot({ path: path.join(work, 'toast.png') });
  await win.click('.toast button:has-text("확인하러 가기")');
  check('[확인하러 가기]를 누르면 그 논문과 용어집 창이 열림', (await titleIs('long.pdf')) && (await win.waitForSelector('#translate-dialog[open] .gl-table').then(() => true, () => false)));
  check('저절로 번역을 시작하지 않음', (await info(ids.long)).status === 'review');
  await home();
  check('라이브러리로 가면 번역 창이 닫히고 "용어집 확인 필요"', (await tagIs(ids.long, /^용어집 확인 필요$/)) && !(await dlgOpen('translate-dialog')), await tag(ids.long));
  await clearToasts();

  // ---- 2. 용어집 창을 띄운 채 바꾸기, 분석하지 않은 논문에는 번역을 시작할 수 없음 ----
  await win.click(`#lib-table [data-tr="${ids.long}"]`);
  await win.waitForSelector('#translate-dialog[open] .gl-table');
  await go('third');
  check('용어집 창을 띄운 채 바꾸면 닫힘 ([이대로 번역 시작]이 다른 논문에 적용될 수 없음)', await until(() => !document.getElementById('translate-dialog').open));
  const refused = await win.evaluate((id) => window.api.startTranslation(id, [{ term: 'a', ko: 'b' }], '').then(() => '시작됨', (e) => e.message), ids.third);
  check('분석하지 않은 논문의 번역 시작은 main에서도 거절', refused !== '시작됨', refused);
  await win.waitForTimeout(1500);
  check('거절된 논문에 기록·번역본 파일이 생기지 않음', (await info(ids.third)).status === 'none' && !fs.existsSync(file('third(KO).pdf')));

  // ---- 3. 용어집을 만드는 중에 바꾸기 ----
  await prepare();
  await labelIs(/용어집 만드는 중/);
  await go('short');
  check('용어집을 만드는 중에 바꿔도 새 논문은 "번역본 만들기"', await labelIs(/^번역본 만들기$/));
  await until(async (id) => (await window.api.translationInfo(id)).status === 'review', ids.third);
  await win.waitForTimeout(500);
  check('용어집이 다 된 뒤에도 새 논문의 버튼·기록은 그대로', (await label()) === '번역본 만들기' && (await info(ids.short)).status === 'none', await label());
  await clearToasts();

  // ---- 4. 번역본이 있는 논문들을 빠르게 바꾸기 ----
  for (const n of ['third', 'short']) {
    await win.evaluate(async (id) => {
      if ((await window.api.translationInfo(id)).status === 'review') await window.api.startTranslation(id, [], '');
    }, ids[n]);
    if (n === 'short') {
      await go('short');
      await prepare();
      await win.click('#translate-dialog[open] [data-act=start]');
    }
    check(`${n}: 번역됨`, await until(async (id) => (await window.api.translationInfo(id)).status === 'done', ids[n], 60000), (await info(ids[n])).status);
  }
  const panes = () => win.evaluate(() => [document.querySelectorAll('#viewer .page').length, document.querySelectorAll('#viewer-ko .page').length]);
  const wrong = [];
  for (let i = 0; i < 3; i++) {
    for (const n of ['short', 'third', 'short', 'third']) {
      await send('documents:open-path-event', file(`${n}.pdf`));
      await win.waitForTimeout([0, 40, 120][i]);
    }
    // 여는 일은 차례로 이어지므로 마지막 논문에서 멈출 때까지 기다린 뒤, 늦게 온 것이 바꾸지 않는지 한 번 더 본다
    await until(() => document.getElementById('doc-title').textContent === 'third.pdf' && document.querySelectorAll('#viewer-ko .page').length === 2 && document.body.dataset.split === 'both', null, 8000);
    await win.waitForTimeout(3000);
    const p = await panes();
    if ((await win.textContent('#doc-title')) !== 'third.pdf') wrong.push('제목이 다름');
    if (p[0] !== 2 || p[1] !== 2 || (await win.evaluate(() => document.body.dataset.split)) !== 'both') wrong.push(p.join('/'));
  }
  await go('short');
  await until(() => document.querySelectorAll('#viewer-ko .page').length === 3 && document.body.dataset.split === 'both');
  const back = await panes();
  check('빠르게 여러 번 바꿔도 원문과 번역본이 같은 논문 (2쪽/2쪽, 3쪽/3쪽)', !wrong.length && back.join() === '3,3', `${wrong.join(' ')} ${back}`);
  await go('long');
  await win.waitForTimeout(1000);
  check('번역본이 없는 논문으로 바꾸면 앞 번역본과 보기 전환이 사라짐', (await win.evaluate(() => document.body.dataset.split)) === 'orig' && (await panes())[1] === 0 && (await win.isHidden('.split-toggle')), (await panes()).join('/'));

  // ---- 5. 실패 ----
  await clearToasts();
  await go('missing');
  fs.rmSync(file('missing.pdf'));
  await prepare();
  check('파일이 없어 분석하지 못하면 파일 이름과 이유를 알리고 버튼이 돌아옴', (await toastIs(/번역 준비를 하지 못했어요.*missing\.pdf.*찾을 수 없/)) && (await labelIs(/^번역본 만들기$/)), await win.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' / ')));
  await win.screenshot({ path: path.join(work, 'fail.png') });
  await clearToasts();
  await go('scan');
  await prepare();
  check('글자가 없는 PDF는 이유를 알리고 기록을 남기지 않음', (await toastIs(/scan\.pdf.*번역할 글을 찾지 못했어요/)) && (await info(ids.scan)).status === 'none');
  await clearToasts();

  await go('gfail');
  await prepare();
  await go('long');
  check('다른 논문을 보는 동안 용어집이 실패하면 어느 논문이 왜 실패했는지 알림', await toastIs(/번역하지 못했어요.*gfail\.pdf.*시험용 용어집 실패/));
  await clearToasts();
  for (const n of ['pfail', 'empty']) {
    await go(n);
    await prepare();
    await win.click('#translate-dialog[open] [data-act=start]');
    await go('long');
    check(`${n}: 다른 논문을 보는 동안 번역이 실패하면 알림`, await toastIs(new RegExp(`번역하지 못했어요.*${n}\\.pdf`), 60000), (await info(ids[n])).status);
  }
  const all = await noted();
  check('용어집·번역 실패와 빈 답 모두 Windows 알림을 요청함', ['gfail', 'pfail', 'empty'].every((n) => all.some((x) => x.includes(`${n}.pdf`) && !x.startsWith('용어집을 확인'))), all.join(' // '));
  check('빈 답은 완료로 기록하지 않음', (await info(ids.empty)).status === 'error' && !all.some((x) => x.startsWith('번역 완료') && x.includes('empty.pdf')), (await info(ids.empty)).error);
  await home();
  const failed = {};
  for (const n of ['gfail', 'pfail', 'empty']) failed[n] = (await tagIs(ids[n], /^번역 실패/)) && (await tag(ids[n]));
  check('라이브러리에 "번역 실패", "번역됨"은 없음', Object.values(failed).every((x) => /^번역 실패/.test(x || '')), JSON.stringify(failed));
  check('번역이 끝난 논문만 "✓ 번역됨"', (await tag(ids.short)) === '✓ 번역됨' && (await tag(ids.third)) === '✓ 번역됨' && (await tag(ids.long)) === '용어집 확인 필요');
  await clearToasts();
  await win.screenshot({ path: path.join(work, 'library.png') });
  await win.selectOption('#lib-tr-filter', 'partial');
  const part = await win.evaluate(() => [...document.querySelectorAll('#lib-table tbody tr[data-id]')].map((r) => r.dataset.id));
  check('"번역 덜 됨"에 확인 필요와 실패가 나옴', ['long', 'gfail', 'pfail', 'empty'].every((n) => part.includes(ids[n])) && part.length === 4, String(part.length));
  await win.selectOption('#lib-tr-filter', '');

  // ---- 6. 서지 창 ----
  const paperOf = (id) => win.evaluate((x) => window.api.getPaper(x), id);
  const openBiblio = async () => {
    await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'paper-info' })));
    await win.waitForSelector('#paper-dialog[open]');
  };
  await go('long');
  await openBiblio();
  await win.fill('#paper-dialog [name=title]', 'Edited for long only');
  await go('third');
  check('서지 창을 띄운 채 바꾸면 적용하지 않고 닫히고, 고친 내용이 있었다고 알림', (await until(() => !document.getElementById('paper-dialog').open)) && (await toastIs(/서지 창을 닫았어요.*long\.pdf/)));
  await win.waitForTimeout(800);
  const [pl, pt] = [await paperOf(ids.long), await paperOf(ids.third)];
  check('두 논문의 서지와 파일 이름이 그대로', pl.title === 'long paper' && pt.title === 'third paper' && fs.existsSync(file('long.pdf')) && fs.existsSync(file('third.pdf')), `${pl.title} / ${pt.title}`);
  await openBiblio();
  check('새 논문의 서지 창에는 새 논문의 서지', (await win.inputValue('#paper-dialog [name=title]')) === 'third paper', await win.inputValue('#paper-dialog [name=title]'));
  await win.fill('#paper-dialog [name=title]', 'Third applied');
  if (await win.isChecked('#paper-dialog [name=doRename]')) await win.uncheck('#paper-dialog [name=doRename]');
  if (await win.isChecked('#paper-dialog [name=doMove]')) await win.uncheck('#paper-dialog [name=doMove]');
  await win.click('#paper-dialog button[value=apply]');
  check('[적용]은 평소처럼 그 논문에만 저장됨', (await until(async (id) => (await window.api.getPaper(id)).title === 'Third applied', ids.third)) && (await paperOf(ids.long)).title === 'long paper');
  await clearToasts();

  // ---- 7. 질문 패널: 실제 처리기를 가짜로 바꾼 뒤에만 질문한다 ----
  await app.evaluate(({ ipcMain }) => {
    globalThis.askSeen = [];
    ipcMain.removeHandler('ask:send');
    ipcMain.handle('ask:send', (_e, req) => void globalThis.askSeen.push({ requestId: req.requestId, docId: req.docId, text: req.paperText.slice(0, 300) }));
  });
  const asked = async (n) => {
    for (const end = Date.now() + 15000; Date.now() < end; await win.waitForTimeout(80)) {
      const x = await app.evaluate(() => globalThis.askSeen);
      if (x.length >= n) return x[n - 1];
    }
    return null;
  };
  const ask = async (q) => {
    await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'ask' })));
    await win.fill('#ask-form textarea', q);
    await win.click('#ask-form [type=submit]');
  };
  await go('long');
  await ask('Question about long');
  await go('third');
  const a1 = await asked(1);
  check('질문을 보내자마자 바꿔도 처음 논문의 본문으로 보냄', a1?.docId === ids.long && /Alpha/.test(a1.text) && !/Gamma/.test(a1.text), a1?.text.slice(0, 40));
  if (a1) {
    await send('ask:event', { requestId: a1.requestId, type: 'delta', text: 'ANSWER-FOR-LONG' });
    await win.waitForTimeout(500);
    const log = await win.textContent('#ask-log');
    check('앞 논문의 답이 새 논문의 대화에 나오지 않음', !/ANSWER-FOR-LONG|Question about long/.test(log), log.trim().slice(0, 60));
    await go('long');
    check('그 논문으로 돌아오면 답이 보임', await until(() => /ANSWER-FOR-LONG/.test(document.getElementById('ask-log').textContent)));
    await go('third');
    await send('ask:event', { requestId: a1.requestId, type: 'error', error: '시험용 질문 실패' });
    check('다른 논문을 보는 동안 질문이 실패하면 어느 논문인지 알림', await toastIs(/질문의 답을 받지 못했어요.*long\.pdf.*시험용 질문 실패/));
  }

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
