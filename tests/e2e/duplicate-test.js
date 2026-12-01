// 같은 논문 중복: 같은 파일 다시 열기, DOI가 같은 논문 적용 시 고르기, 제목·저자·연도 중복 의심 보기와 "다른 논문임",
// 이름 변경 때 같은 이름 파일을 덮어쓰지 않음. 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/duplicate-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
const other = path.join(work, 'downloads');
fs.mkdirSync(docs, { recursive: true });
fs.mkdirSync(other, { recursive: true });
const a = path.join(docs, 'deep.pdf');
const aCopy = path.join(other, 'deep (1).pdf');
const y = path.join(other, 'tables.pdf');
const z = path.join(other, 'dense.pdf');
fs.copyFileSync(path.join(fixtures, 'nature14539.pdf'), a);
fs.copyFileSync(path.join(fixtures, 'nature14539.pdf'), aCopy);
fs.copyFileSync(path.join(fixtures, 'tables.pdf'), y);
fs.copyFileSync(path.join(fixtures, 'dense.pdf'), z);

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
  const until = async (fn, arg, tries = 60) => {
    for (let k = 0; k < tries; k++) {
      if (await win.evaluate(fn, arg)) return true;
      await win.waitForTimeout(150);
    }
    return false;
  };
  const send = (ch, arg) => app.evaluate(({ BrowserWindow }, [c, x]) => BrowserWindow.getAllWindows()[0].webContents.send(c, x), [ch, arg]);
  const lib = () => win.evaluate(() => window.api.listLibrary());

  // 기존 논문 X (DOI 있음)
  const xId = await win.evaluate(async (p) => {
    const { doc } = await window.api.openPath(p);
    await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title: 'Deep learning', authors: [{ family: 'LeCun', given: 'Yann' }], year: 2015, doi: '10.1038/nature14539', journal: 'Nature' });
    await window.api.addAnnotation({ docId: doc.id, page: 1, kind: 'highlight', color: '#ffd54f', text: '핵심', note: '내 메모', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.02 }] });
    return doc.id;
  }, a);

  // ---- 1. 내용이 같은 파일을 다른 위치에서 다시 열기 ----
  const r = await win.evaluate((p) => window.api.openPath(p).then((x) => ({ id: x.doc.id, path: x.doc.path, alreadyIn: x.alreadyIn })), aCopy);
  let l = await lib();
  check('같은 파일을 다른 곳에서 열면: 새로 저장하지 않음', l.length === 1 && r.id === xId && !!r.alreadyIn, JSON.stringify(r.alreadyIn));
  check('기존 항목의 위치를 바꾸지 않음 (다운로드 사본이 원래 파일을 대신하지 않음)', l[0].doc.path === a && r.path === a);
  check('새로 연 파일은 지우거나 옮기지 않음', fs.existsSync(aCopy) && fs.existsSync(a));
  await send('documents:open-path-event', aCopy);
  await until(() => document.body.dataset.view === 'reader');
  await win.waitForTimeout(500);
  check('읽기 화면에서 열면 "이미 라이브러리에 있는 문서" 알림', /이미 라이브러리에 있는 문서/.test((await win.textContent('#toasts').catch(() => '')) ?? ''));
  if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');
  await send('menu:command', 'home');
  await until(() => document.body.dataset.view === 'home');

  // ---- 2. 다른 파일인데 DOI가 같은 논문: [적용]할 때 고르기 → [기존 논문 열기] ----
  await send('documents:open-path-event', y);
  await until(() => document.body.dataset.view === 'reader');
  await win.waitForTimeout(1500);
  if (!(await win.isVisible('#paper-dialog[open]'))) await send('menu:command', 'paper-info');
  await win.waitForSelector('#paper-dialog[open]');
  await win.check('#paper-dialog [name=isPaper]');
  await win.fill('#paper-dialog [name=doi]', '10.1038/NATURE14539');
  await win.fill('#paper-dialog [name=title]', 'Deep learning (accepted manuscript)');
  await win.uncheck('#paper-dialog [name=doRename]');
  if (await win.isEnabled('#paper-dialog [name=doMove]')) await win.uncheck('#paper-dialog [name=doMove]');
  await win.click('#paper-dialog button[value=apply]');
  await win.waitForSelector('#app-dialog[open]', { timeout: 8000 }).catch(() => {});
  const msg = (await win.textContent('#app-dialog').catch(() => '')) ?? '';
  check('DOI가 같으면 고르는 창: 기존 항목 제목·위치·메모 수', /이미 라이브러리에 있는 논문/.test(msg) && /DOI가 같습니다/.test(msg) && msg.includes(a) && /메모 1개/.test(msg), msg.replace(/\s+/g, ' ').slice(0, 200));
  check('선택지: 기존 논문 열기(기본)·그래도 따로 저장·다른 논문임', /기존 논문 열기/.test(msg) && /그래도 따로 저장/.test(msg) && /다른 논문임/.test(msg) && (await win.evaluate(() => document.activeElement?.textContent)) === '기존 논문 열기');
  await win.click('#app-dialog button[value=open]');
  await until((id) => document.body.dataset.view === 'reader' && document.title.includes('deep'), xId);
  await win.waitForTimeout(500);
  l = await lib();
  check('[기존 논문 열기]: 새 항목은 라이브러리에 넣지 않고, 파일은 그대로', l.length === 1 && fs.existsSync(y), String(l.length));
  check('[기존 논문 열기]: 기존 논문이 열림', /deep/.test(await win.textContent('#doc-title')));
  await send('menu:command', 'home');
  await until(() => document.body.dataset.view === 'home');

  // ---- 3. 제목·제1저자·연도가 같은 논문(DOI 없음): 중복 의심 보기와 "다른 논문임" ----
  const zId = await win.evaluate(async (p) => {
    const { doc } = await window.api.openPath(p);
    await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title: 'Deep Learning.', authors: [{ family: 'Lecun', given: 'Y.' }], year: 2015, doi: '' });
    return doc.id;
  }, z);
  const groups = await win.evaluate(() => window.api.duplicateGroups());
  check('제목(정규화)·제1저자·연도가 같으면 중복 의심 묶음', groups.length === 1 && groups[0].level === 'title' && groups[0].docIds.includes(xId) && groups[0].docIds.includes(zId), JSON.stringify(groups));
  await send('menu:command', 'home');
  await win.waitForSelector('#lib-tree [data-node=dups]');
  await win.click('#lib-tree [data-node=dups]');
  check('라이브러리 "중복 의심" 보기에 두 항목', (await win.locator('#lib-table tbody tr[data-id]').count()) === 2 && /중복 의심/.test(await win.textContent('#lib-table tbody')));
  // 줄 한가운데에는 번역 표시 버튼이 있어 누르면 논문이 열린다 → 제목을 누른다
  await win.click(`#lib-table tr[data-id="${xId}"] .title`);
  await win.click(`#lib-table tr[data-id="${zId}"] .title`, { modifiers: ['Control'] });
  await win.locator(`#lib-table tr[data-id="${zId}"] .title`).click({ button: 'right' });
  await win.click('#ctx-menu [data-menu=not-dup]');
  await win.waitForTimeout(500);
  check('"다른 논문임"으로 표시하면 중복 의심에서 빠짐', (await win.evaluate(() => window.api.duplicateGroups())).length === 0 && !(await win.isVisible('#lib-tree [data-node=dups]')));
  check('다른 논문임 뒤에는 적용 때도 다시 묻지 않음', (await win.evaluate((id) => window.api.findDuplicates(id), zId)).length === 0);

  // ---- 4. 이름 바꿀 때 같은 이름 파일이 있으면 덮어쓰지 않음 ----
  fs.writeFileSync(path.join(other, 'LeCun(2015)_Deep learning.pdf'), 'not a pdf');
  const renamed = await win.evaluate((id) => window.api.renameDocument(id, 'LeCun(2015)_Deep learning.pdf'), zId);
  check('같은 이름이 있으면 " (2)"를 붙이고 기존 파일은 그대로', /LeCun\(2015\)_Deep learning \(2\)\.pdf$/.test(renamed.path) && fs.readFileSync(path.join(other, 'LeCun(2015)_Deep learning.pdf'), 'utf8') === 'not a pdf', renamed.path);

  // ---- 5. 그 이름에 내용이 똑같은 파일이 이미 있으면 "(2)" 사본을 만들지 않음 ----
  const same = path.join(other, 'Same(2015)_Deep.pdf');
  fs.copyFileSync(renamed.path, same); // 4번에서 이름이 바뀐 파일과 같은 내용
  const r5 = await win.evaluate((id) => window.api.renameDocument(id, 'Same(2015)_Deep.pdf'), zId);
  check('같은 내용의 파일이 그 이름에 있으면 그 파일을 씀 ("(2)" 사본 없음)', r5.path === same && !fs.existsSync(path.join(other, 'Same(2015)_Deep (2).pdf')), r5.path);

  // ---- 6. 기록은 "이름 (2).pdf"인데 그 파일이 없고 "이름.pdf"만 있으면 위치를 고친다 ----
  const k2 = path.join(docs, 'Kace (2).pdf');
  const k1 = path.join(docs, 'Kace.pdf');
  fs.copyFileSync(path.join(fixtures, 'kace.pdf'), k2);
  const kId = await win.evaluate((p) => window.api.openPath(p).then((x) => x.doc.id), k2);
  fs.renameSync(k2, k1);
  const moved = await win.evaluate((id) => window.api.relocateDocument(id), kId);
  check('"(2)" 사본이 없어지면 같은 내용의 "이름.pdf"로 위치를 고침', moved?.path === k1, moved?.path);
  fs.copyFileSync(path.join(fixtures, 'ijaseit.pdf'), path.join(docs, 'Gone (3).pdf'));
  const gId = await win.evaluate((p) => window.api.openPath(p).then((x) => x.doc.id), path.join(docs, 'Gone (3).pdf'));
  fs.unlinkSync(path.join(docs, 'Gone (3).pdf'));
  fs.copyFileSync(path.join(fixtures, 'lookalike.pdf'), path.join(docs, 'Gone.pdf'));
  check('이름만 같고 내용이 다른 파일로는 고치지 않음', (await win.evaluate((id) => window.api.relocateDocument(id), gId)) === null);

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
