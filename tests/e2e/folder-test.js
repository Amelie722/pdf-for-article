// 폴더 컬렉션: 연결 확인 창, 처음 읽기, 새 파일·이름 변경·옮기기·없어짐 자동 반영, 파일과 메모를 지우지 않음,
// 폴더가 안 보이거나 한꺼번에 비어 보일 때, 다시 연결, 손으로 넣고 빼기 막기, 지운 문서를 되살리지 않음, 서지 창의 이동 체크,
// MD는 [적용]한 뒤에만, 앱이 꺼진 사이의 변화, 수백 개.
// 폴더 고르기 창과 탐색기는 가짜로 바꾼 뒤에만 누른다. 논문이 아닌 PDF만 써서 인터넷에 묻지 않는다.
// 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/folder-test.js <프로젝트> <작업 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { _electron: electron } = require('playwright-core');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const [project, workArg] = process.argv.slice(2);
const work = path.resolve(workArg);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const J = path.join;
const root = J(work, '연결 폴더');
const root2 = J(work, '옮긴 폴더');
const hold = J(work, 'hold');
const outside = J(work, 'outside');
const papers = J(work, 'papers');
const many = J(work, 'many');
for (const d of [J(root, 'sub', 'v1.2'), hold, outside, papers, many]) fs.mkdirSync(d, { recursive: true });

const pdf = async (text) => {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.Helvetica);
  d.addPage([400, 300]).drawText(`Shopping memo ${text}`, { x: 40, y: 200, size: 14, font });
  return Buffer.from(await d.save());
};
/** 폴더 안의 모든 파일 (지워지거나 생긴 것이 없는지 보려고) */
const tree = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(J(dir, e.name)) : [J(dir, e.name)]));

const launch = async () => {
  const app = await electron.launch({
    executablePath: J(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: J(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_FAKE_TRANSLATE: '1', PAPER_READER_FOLDER_POLL_MS: '700' },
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
  await win.waitForSelector('#lib-tree .node', { state: 'attached' });
  // 진짜 창이 뜨지 않게 아무것도 누르기 전에 바꾼다
  await app.evaluate(({ dialog, shell }) => {
    globalThis.pick = '';
    globalThis.opened = [];
    dialog.showOpenDialog = async () => ({ canceled: !globalThis.pick, filePaths: globalThis.pick ? [globalThis.pick] : [] });
    shell.openPath = async (p) => (globalThis.opened.push(p), '');
  });
  return { app, win };
};

(async () => {
  const put = async (file, text) => fs.writeFileSync(file, await pdf(text));
  await put(J(root, 'a.pdf'), 'A');
  await put(J(root, 'sub', 'b.pdf'), 'B');
  await put(J(root, 'sub', 'v1.2', 'c.pdf'), 'C');
  await put(J(root, 'd.pdf'), 'D');
  await put(J(outside, 'lib.pdf'), 'LIB');
  await put(J(outside, 'other.pdf'), 'OTHER');
  fs.copyFileSync(J(outside, 'lib.pdf'), J(root, 'lib copy.pdf'));
  await put(J(root, 'a(KO).pdf'), 'KO');
  await put(J(root, '~$temp.pdf'), 'TEMP');
  fs.writeFileSync(J(root, 'half.pdf.crdownload'), 'x');
  fs.writeFileSync(J(root, 'broken.pdf'), 'this is not a pdf');

  let { app, win } = await launch();
  const until = async (fn, arg, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await win.waitForTimeout(80)) if (await win.evaluate(fn, arg)) return true;
    return false;
  };
  const pick = (p) => app.evaluate((_e, x) => void (globalThis.pick = x), p);
  const colls = () => win.evaluate(() => window.api.listCollections());
  const items = () => win.evaluate(() => window.api.listLibrary());
  /** 컬렉션에 든 문서의 파일 이름 (라이브러리에 보이는 것만) */
  const inside = async (cid) => (await items()).filter((i) => i.collectionIds.includes(cid)).map((i) => i.doc.fileName).sort().join();
  const insideIs = async (cid, want, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await win.waitForTimeout(150)) if ((await inside(cid)) === want) return true;
    return false;
  };
  const stateIs = (cid, st, ms = 15000) => until(async ([c, s]) => (await window.api.listCollections()).find((x) => x.id === c)?.folder?.state === s, [cid, st], ms);
  const dialogText = async () => (await win.waitForSelector('#app-dialog[open]'), win.textContent('#app-dialog'));
  const ok = () => win.click('#app-dialog button[value=ok]');
  const menu = async (cid, act) => {
    await win.click(`#lib-tree [data-node="${cid}"]`, { button: 'right' });
    await win.click(`#ctx-menu [data-cm=${act}]`);
  };
  const docOf = async (name) => (await items()).find((i) => i.doc.fileName === name)?.doc;
  const mds = () => [...tree(root), ...tree(outside), ...tree(papers)].filter((f) => f.endsWith('.md'));

  const lib = await win.evaluate(async (p) => (await window.api.openPath(p)).doc, J(outside, 'lib.pdf'));
  const other = await win.evaluate(async (p) => (await window.api.openPath(p)).doc, J(outside, 'other.pdf'));
  await win.click('[data-view-mode=list]');
  const before = tree(root).sort().join('\n');

  // ---- 1. 폴더로 새 컬렉션 만들기 ----
  await pick(root);
  await win.click('[data-lib=folder]');
  const msg = await dialogText();
  check('연결 전에 PDF 수(바로 아래 4, 하위 포함 6), 빼는 번역본 1개를 보여 줌', /PDF 4개\(하위 폴더 포함 6개\)/.test(msg) && /번역본 1개/.test(msg), msg.slice(0, 160));
  check('파일을 건드리지 않음, MD는 [적용]할 때, 인터넷 서지 찾기를 알림. 하위 폴더 포함은 기본 켜짐',
    /옮기거나 복사하거나 지우지 않아요/.test(msg) && /\[적용\]하면/.test(msg) && /인터넷에서 서지/.test(msg) && (await win.isChecked('#app-dialog [name=app-check]')));
  await win.screenshot({ path: J(work, 'confirm.png') });
  check('확인하기 전에는 연결하지 않음', (await colls()).length === 0);
  await ok();
  await until(async () => (await window.api.listCollections()).length === 1);
  const c1 = (await colls())[0].id;
  check('처음 읽기: PDF 5개만 들어옴 (하위 폴더 포함, 번역본·임시·내려받는 중·깨진 파일은 빼고)', await insideIs(c1, 'a.pdf,b.pdf,c.pdf,d.pdf,lib.pdf'), await inside(c1));
  await stateIs(c1, 'ok');
  const info = (await colls())[0];
  check('컬렉션 이름은 폴더 이름, 읽지 못한 파일은 이유와 함께 남김', info.name === '연결 폴더' && info.folder.unread.length === 1 && /broken\.pdf/.test(info.folder.unread[0]), JSON.stringify(info.folder.unread));
  check('이미 있던 문서는 새로 만들지 않고, 원래 위치를 그대로 둠', (await docOf('lib.pdf')).path === lib.path && (await items()).length === 6, String((await items()).length));
  check('만든 컬렉션을 보여 주고 폴더 표시·경로·버튼이 나옴',
    (await until(() => !document.getElementById('lib-folder').hidden)) && (await win.textContent('#lib-folder')).includes(root) && (await win.textContent(`#lib-tree [data-node="${c1}"]`)).includes('PC 폴더') && (await win.getAttribute(`#lib-tree [data-node="${c1}"]`, 'title')).includes(root));
  await win.waitForTimeout(500);
  await win.screenshot({ path: J(work, 'linked.png') });
  const detected = await until(async (ids) => (await Promise.all(ids.map((id) => window.api.getPaper(id)))).every(Boolean), (await items()).filter((i) => i.collectionIds.includes(c1)).map((i) => i.doc.id), 30000);
  check('들어온 문서를 뒤에서 논문인지 판정함 (서지 창은 뜨지 않음)', detected && !(await win.isVisible('#paper-dialog')));
  check('폴더의 파일은 하나도 바뀌지 않음 (MD도 생기지 않음)', tree(root).sort().join('\n') === before);
  await win.click('#lib-folder [data-folder=open]');
  await win.waitForTimeout(300);
  check('[폴더 열기]는 연결한 폴더를 엶', (await app.evaluate(() => globalThis.opened)).join() === root);

  // ---- 2. 자동 반영 ----
  const body = await pdf('NEW');
  const count = (await items()).length;
  fs.writeFileSync(J(root, 'new.pdf'), body.subarray(0, 300));
  await win.waitForTimeout(1300);
  fs.appendFileSync(J(root, 'new.pdf'), body.subarray(300, 500));
  await win.waitForTimeout(1300);
  fs.appendFileSync(J(root, 'new.pdf'), body.subarray(500));
  check('새 PDF가 저절로 들어옴', await insideIs(c1, 'a.pdf,b.pdf,c.pdf,d.pdf,lib.pdf,new.pdf'), await inside(c1));
  await win.waitForTimeout(2500);
  check('쓰는 중인 PDF를 먼저 넣지 않음 (문서는 하나만 늘어남)', (await items()).length === count + 1, `${count} → ${(await items()).length}`);

  const [a, b, c] = [await docOf('a.pdf'), await docOf('b.pdf'), await docOf('c.pdf')];
  for (const d of [a, c]) await win.evaluate((id) => window.api.addAnnotation({ docId: id, page: 1, kind: 'highlight', color: '#ffeb3b', text: 't', note: '메모', rects: [] }), d.id);
  fs.renameSync(J(root, 'a.pdf'), J(root, 'sub', 'renamed.pdf'));
  fs.renameSync(J(root, 'sub', 'b.pdf'), J(root, 'b.pdf'));
  check('이름을 바꾸고 옮긴 파일을 같은 문서로 따라감',
    (await insideIs(c1, 'b.pdf,c.pdf,d.pdf,lib.pdf,new.pdf,renamed.pdf')) && (await docOf('renamed.pdf')).id === a.id && (await docOf('renamed.pdf')).path === J(root, 'sub', 'renamed.pdf') && (await docOf('b.pdf')).path === J(root, 'b.pdf') && (await docOf('b.pdf')).id === b.id, await inside(c1));
  check('메모도 그대로', (await win.evaluate((id) => window.api.listAnnotations(id), a.id)).length === 1);

  fs.renameSync(J(root, 'sub', 'v1.2'), J(root, 'sub', 'v1.3'));
  let followed = false;
  for (let k = 0; k < 60 && !followed; k++, await win.waitForTimeout(150)) followed = (await docOf('c.pdf'))?.path === J(root, 'sub', 'v1.3', 'c.pdf');
  check('하위 폴더의 이름을 바꿔도 따라감', followed, (await docOf('c.pdf'))?.path);
  fs.renameSync(J(root, 'sub', 'v1.3', 'c.pdf'), J(hold, 'c.pdf'));
  check('파일이 없어지면 이 컬렉션에서만 빠짐', await insideIs(c1, 'b.pdf,d.pdf,lib.pdf,new.pdf,renamed.pdf'), await inside(c1));
  check('문서와 메모는 라이브러리에 남음', !!(await docOf('c.pdf')) && (await win.evaluate((id) => window.api.listAnnotations(id), c.id)).length === 1);
  await win.click('#lib-tree [data-node=all]');
  check('파일이 없는 문서는 "파일 없음"으로 보임', await until((id) => /파일 없음/.test(document.querySelector(`#lib-table tr[data-id="${id}"]`)?.textContent ?? ''), c.id));
  check('파일이 있는 문서에는 표시하지 않음', (await win.locator('.missing-tag').count()) === 1, String(await win.locator('.missing-tag').count()));

  // ---- 3. 손으로 넣고 빼기 ----
  await win.click(`#lib-tree [data-node="${c1}"]`);
  await win.click(`#lib-table tr[data-id="${a.id}"] .title`);
  await win.click('#lib-unlink');
  const blocked = await dialogText();
  await ok();
  check('폴더에 있는 문서는 컬렉션에서 뺄 수 없고 이유를 보임', /뺄 수 없/.test(blocked) && (await inside(c1)).includes('renamed.pdf'), blocked.slice(0, 80));
  await win.evaluate(([cid, id]) => {
    const dt = new DataTransfer();
    dt.setData('application/x-paper-ids', JSON.stringify([id]));
    document.querySelector(`#lib-tree [data-node="${cid}"]`).dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, [c1, other.id]);
  const dragged = await dialogText();
  await ok();
  const refused = await win.evaluate(([cid, id]) => window.api.addToCollection(cid, [id]).then(() => '들어감', (e) => e.message), [c1, other.id]);
  check('끌어다 넣기를 막고 안내함 (main에서도 막음)', /그 폴더에 넣어/.test(dragged) && refused !== '들어감' && !(await inside(c1)).includes('other.pdf'), refused.slice(0, 90));

  // ---- 4. 라이브러리에서 지운 문서 ----
  const d = await docOf('d.pdf');
  await win.evaluate((id) => window.api.deleteDocuments([id], { trashFiles: false }), d.id);
  await win.click('#lib-folder [data-folder=rescan]');
  await win.waitForTimeout(1500);
  fs.renameSync(J(root, 'd.pdf'), J(root, 'd2.pdf'));
  await win.waitForTimeout(4500);
  check('라이브러리에서 지운 문서는 다시 읽거나 파일 이름이 바뀌어도 되살아나지 않음', !(await items()).some((i) => i.doc.id === d.id));
  await win.evaluate((id) => window.api.restoreDocuments([id]), d.id);
  check('되돌리면 바뀐 이름으로 컬렉션에 그대로 있음', (await inside(c1)) === 'b.pdf,d2.pdf,lib.pdf,new.pdf,renamed.pdf', await inside(c1));

  // ---- 5. 폴더가 안 보일 때 ----
  const full = await inside(c1);
  fs.renameSync(root, root2);
  check('폴더가 없어지면 "폴더를 찾을 수 없음"', await stateIs(c1, 'missing'), JSON.stringify((await colls())[0].folder));
  await win.waitForTimeout(2000);
  check('그동안 컬렉션은 그대로', (await inside(c1)) === full, await inside(c1));
  check('화면에 상태와 [다시 연결…]', await until(() => /폴더를 찾을 수 없음/.test(document.getElementById('lib-folder').textContent) && !!document.querySelector('#lib-folder [data-folder=link]')));
  await win.screenshot({ path: J(work, 'missing.png') });
  fs.renameSync(root2, root);
  check('폴더가 돌아오면 저절로 다시 맞춤', (await stateIs(c1, 'ok')) && (await inside(c1)) === full);

  const pdfs = tree(root).filter((f) => f.endsWith('.pdf'));
  pdfs.forEach((f, i) => fs.renameSync(f, J(hold, `${i}.bin`)));
  check('PDF가 한꺼번에 안 보이면 빼지 않고 확인을 기다림', (await stateIs(c1, 'empty')) && (await inside(c1)) === full, await inside(c1));
  await win.click('#lib-folder [data-folder=rescan]');
  await win.waitForTimeout(1500);
  check('[지금 다시 읽기]만으로는 비우지 않음', (await inside(c1)) === full);
  await win.click('#lib-folder [data-folder=empty]');
  await dialogText();
  await ok();
  check('정말 비웠다고 확인하면 컬렉션에서만 빠짐', (await insideIs(c1, '')) && (await items()).length === 7, `${await inside(c1)} / ${(await items()).length}`);
  pdfs.forEach((f, i) => fs.renameSync(J(hold, `${i}.bin`), f));
  check('파일을 되돌리면 같은 문서로 다시 들어옴', (await insideIs(c1, full)) && (await docOf('renamed.pdf')).id === a.id, await inside(c1));
  await stateIs(c1, 'ok');

  // ---- 6. 연결할 수 없는 폴더 ----
  for (const [p, re, n] of [[root, /이미 "연결 폴더"/, '이미 연결한 폴더'], [path.parse(root).root, /드라이브 전체/, '드라이브 전체']]) {
    await pick(p);
    await win.click('[data-lib=folder]');
    const t = await dialogText();
    await ok();
    check(`${n}는 이유를 보이고 연결하지 않음`, re.test(t) && (await colls()).length === 1, t.slice(0, 90));
  }
  // 겹치는 폴더(하위 폴더)를 쓰던 컬렉션에, 하위 폴더는 빼고 연결
  fs.mkdirSync(J(root, 'sub', 'deeper'));
  await put(J(root, 'sub', 'deeper', 'e.pdf'), 'E');
  const c2 = await win.evaluate(async (id) => {
    const x = await window.api.createCollection('쓰던 것', null);
    await window.api.addToCollection(x.id, [id]);
    window.dispatchEvent(new CustomEvent('app:command', { detail: 'markdown-run' }));
    return x.id;
  }, other.id);
  await win.waitForTimeout(300);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'home'));
  await win.waitForSelector(`#lib-tree [data-node="${c2}"]`);
  await pick(J(root, 'sub'));
  await menu(c2, 'link');
  await dialogText();
  await win.uncheck('#app-dialog [name=app-check]');
  await ok();
  check('쓰던 컬렉션에 연결: 있던 문서는 남고, 하위 폴더를 빼면 바로 아래 PDF만. 다른 연결과 겹쳐도 됨', await insideIs(c2, 'other.pdf,renamed.pdf'), await inside(c2));
  check('바깥 폴더 컬렉션에도 새 파일이 들어옴', await insideIs(c1, 'b.pdf,d2.pdf,e.pdf,lib.pdf,new.pdf,renamed.pdf'), await inside(c1));
  const r = await win.evaluate(([cid, ids]) => window.api.removeFromCollection(cid, ids), [c2, [other.id, a.id]]);
  check('손으로 넣었던 문서는 뺄 수 있고, 폴더의 문서만 남음', r.kept === 1 && (await inside(c2)) === 'renamed.pdf', await inside(c2));

  // ---- 7. 서지 창: 이동은 꺼 두고, MD는 적용한 뒤 최종 이름으로 ----
  await pick(papers);
  await win.evaluate(() => window.api.choosePaperFolder());
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), J(root, 'b.pdf'));
  await until(() => document.getElementById('doc-title').textContent === 'b.pdf');
  await win.waitForTimeout(5000);
  check('열기만 해서는 MD가 생기지 않음', mds().length === 0, mds().join());
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'paper-info' })));
  await win.waitForSelector('#paper-dialog[open]');
  await win.check('#paper-dialog [name=isPaper]');
  check('"논문 폴더로 옮기기"가 꺼져 있고 이유를 안내함', !(await win.isChecked('#paper-dialog [name=doMove]')) && /연결 폴더.*빠지므로 꺼 두었어요/.test(await win.textContent('#paper-dialog .pd-folder')), await win.textContent('#paper-dialog .pd-folder'));
  await win.fill('#paper-dialog [name=title]', 'Folder memo');
  await win.fill('#paper-dialog [name=fileName]', 'applied.pdf');
  await win.check('#paper-dialog [name=doRename]');
  await win.click('#paper-dialog button[value=apply]');
  let madeMd = false;
  for (let k = 0; k < 60 && !madeMd; k++, await win.waitForTimeout(150)) madeMd = fs.existsSync(J(root, 'applied.md'));
  check('[적용]하면 바꾼 이름으로 PDF 옆에 MD가 하나만 생김', madeMd && fs.existsSync(J(root, 'applied.pdf')) && mds().length === 1, mds().join());
  check('이름을 바꿔도 컬렉션에 그대로 (같은 문서)', (await insideIs(c1, 'applied.pdf,d2.pdf,e.pdf,lib.pdf,new.pdf,renamed.pdf')) && (await docOf('applied.pdf')).id === b.id, await inside(c1));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'home'));
  await until(() => document.body.dataset.view === 'home');

  // ---- 8. 다시 연결 (폴더를 옮긴 경우) ----
  // 하위 폴더(sub)도 다른 컬렉션에 연결돼 있다: 앱이 폴더를 열어 두고 있으면 Windows가 이름 변경을 막는다
  let renameError = '';
  try {
    fs.renameSync(root, root2);
  } catch (e) {
    renameError = e.message;
  }
  check('앱이 켜져 있어도 연결한 폴더와 그 위 폴더의 이름을 바꿀 수 있음', !renameError, renameError);
  await stateIs(c1, 'missing');
  await pick(root2);
  await menu(c1, 'link');
  await dialogText();
  await ok();
  let relinked = false;
  for (let k = 0; k < 80 && !relinked; k++, await win.waitForTimeout(150)) relinked = (await docOf('renamed.pdf'))?.path === J(root2, 'sub', 'renamed.pdf') && (await docOf('applied.pdf'))?.path === J(root2, 'applied.pdf');
  check('옮긴 폴더에 [다시 연결]하면 문서 위치도 새 폴더로', relinked && (await inside(c1)) === 'applied.pdf,d2.pdf,e.pdf,lib.pdf,new.pdf,renamed.pdf' && (await docOf('renamed.pdf')).id === a.id, (await docOf('renamed.pdf'))?.path);
  check('같은 파일이 밖에도 있는 문서의 위치는 여전히 그대로', (await docOf('lib.pdf')).path === lib.path);
  await stateIs(c1, 'ok');

  // ---- 9. 앱이 꺼진 사이의 변화 ----
  await app.close();
  await put(J(root2, 'while-closed.pdf'), 'CLOSED');
  fs.renameSync(J(root2, 'new.pdf'), J(hold, 'new.pdf'));
  ({ app, win } = await launch());
  check('앱이 꺼진 사이에 생기고 없어진 파일을 켤 때 맞춤', await insideIs(c1, 'applied.pdf,d2.pdf,e.pdf,lib.pdf,renamed.pdf,while-closed.pdf'), await inside(c1));

  // ---- 10. 연결 끊기 ----
  await win.click('[data-view-mode=list]');
  await menu(c1, 'unlink');
  await dialogText();
  await ok();
  await until(async (cid) => !(await window.api.listCollections()).find((x) => x.id === cid).folder, c1);
  await put(J(root2, 'after.pdf'), 'AFTER');
  await win.waitForTimeout(4000);
  check('연결을 끊으면 문서는 남고 폴더의 변화는 반영하지 않음', (await inside(c1)) === 'applied.pdf,d2.pdf,e.pdf,lib.pdf,renamed.pdf,while-closed.pdf', await inside(c1));
  check('끊은 뒤에는 뺄 수 있음', (await win.evaluate(([cid, id]) => window.api.removeFromCollection(cid, [id]), [c1, a.id])).kept === 0 && !(await inside(c1)).includes('renamed.pdf'));
  await win.evaluate((cid) => window.api.deleteCollection(cid), c2);

  // ---- 11. 수백 개 ----
  const base = await pdf('MANY');
  for (let i = 0; i < 400; i++) fs.writeFileSync(J(many, `m${String(i).padStart(3, '0')}.pdf`), Buffer.concat([base, Buffer.from(`\n%${i}\n`), Buffer.alloc(300_000, i % 250)]));
  await win.waitForTimeout(1800);
  await pick(many);
  await win.click('[data-lib=folder]');
  check('400개: 확인 창의 수', /PDF 400개/.test(await dialogText()));
  await app.evaluate(() => {
    globalThis.gap = 0;
    let last = Date.now();
    setInterval(() => {
      const n = Date.now();
      globalThis.gap = Math.max(globalThis.gap, n - last - 20);
      last = n;
    }, 20);
  });
  await win.evaluate(() => {
    window.gap = 0;
    window.seen = new Set();
    let last = performance.now();
    const tick = () => {
      const n = performance.now();
      window.gap = Math.max(window.gap, n - last);
      last = n;
      for (const t of document.querySelectorAll('.pc-tag')) if (/^\d+\/\d+$/.test(t.textContent)) window.seen.add(t.textContent);
      setTimeout(tick, 16);
    };
    tick();
  });
  const t0 = Date.now();
  await ok();
  await until(async () => (await window.api.listCollections()).some((x) => x.name === 'many'));
  const c3 = (await colls()).find((x) => x.name === 'many').id;
  await stateIs(c3, 'ok', 90000);
  const n = (await items()).filter((i) => i.collectionIds.includes(c3)).length;
  const gaps = [await app.evaluate(() => globalThis.gap), Math.round(await win.evaluate(() => window.gap))];
  const seen = await win.evaluate(() => [...window.seen]);
  check('400개가 모두 들어오고 진행이 보임', n === 400 && seen.length > 0, `${n}개, ${Date.now() - t0}ms, 진행 ${seen.slice(0, 5).join(' ')}`);
  check('그동안 앱이 오래 멈추지 않음 (한 번에 1초 안쪽)', Math.max(...gaps) < 1000, `main ${gaps[0]}ms, 화면 ${gaps[1]}ms`);
  check('400개 폴더에도 MD가 생기지 않음', !fs.readdirSync(many).some((f) => f.endsWith('.md')));

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
