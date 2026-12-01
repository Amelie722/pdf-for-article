// 하루 한 번 중복 점검: 이름이 같거나 한 글자만 다른 컬렉션, 담긴 문서가 거의 같은 컬렉션, 같은 논문. 기호만 다른 이름은 다른 것으로 본다.
// 저절로 합치거나 지우지 않음, 합치기(취소·하위 컬렉션·폴더 컬렉션), 다시 알리지 않기, 하루에 한 번, 없으면 알리지 않음, 끄기, 지금 점검하기.
// 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/collection-check-test.js <프로젝트> <작업 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { _electron: electron } = require('playwright-core');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const [project, work] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
fs.mkdirSync(docs, { recursive: true });

(async () => {
  const files = [];
  for (let i = 1; i <= 6; i++) {
    const d = await PDFDocument.create();
    const font = await d.embedFont(StandardFonts.Helvetica);
    d.addPage([400, 300]).drawText(`Document ${i}`, { x: 40, y: 200, size: 14, font });
    files.push(path.join(docs, `doc${i}.pdf`));
    fs.writeFileSync(files[i - 1], await d.save());
  }
  /** 앱을 켜고, 숨은 창인지 먼저 확인한다. 점검은 시험에서 기본으로 꺼져 있어 따로 켠다 */
  const launch = async () => {
    const app = await electron.launch({
      executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
      args: [process.env.PAPER_READER_APP_DIR || project],
      env: { ...process.env, PAPER_READER_DATA_DIR: path.join(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_COLL_CHECK: '1' },
    });
    const win = await app.firstWindow();
    win.setDefaultTimeout(10000);
    win.on('pageerror', (e) => check('화면 오류 없음', false, e.message));
    const hidden = await app.evaluate(({ BrowserWindow, screen }) => {
      const w = BrowserWindow.getAllWindows()[0];
      const b = w.getBounds();
      const onScreen = screen.getAllDisplays().some(({ bounds: x }) => b.x < x.x + x.width && b.x + b.width > x.x && b.y < x.y + x.height && b.y + b.height > x.y);
      return !onScreen && w.getOpacity() === 0 && !w.isFocused() && !w.isFocusable();
    });
    if (!hidden) {
      check('시험 창이 화면에 안 보이고 포커스를 받지 않음', false);
      await app.close();
      process.exit(1);
    }
    await win.waitForSelector('#lib-table', { state: 'attached' });
    const until = async (fn, arg, ms = 8000) => {
      for (const end = Date.now() + ms; Date.now() < end; await win.waitForTimeout(80)) if (await win.evaluate(fn, arg)) return true;
      return false;
    };
    return { app, win, until };
  };
  const toastSeen = ({ until }, ms) => until(() => [...document.querySelectorAll('.toast')].some((t) => /겹치는 것이 있어요/.test(t.textContent)), null, ms);

  // ---- 1. 겹치는 것이 없으면 알리지 않음 ----
  let x = await launch();
  check('시험 창이 화면에 안 보이고 포커스를 받지 않음', true);
  await x.win.waitForTimeout(6500);
  check('겹치는 것이 없으면 알리지 않음', !(await toastSeen(x, 300)));

  const made = await x.win.evaluate(async (list) => {
    const d = [];
    for (const p of list) d.push((await window.api.openPath(p)).doc.id);
    const paper = (id, title, doi) => window.api.updatePaper(id, { isPaper: true, confirmed: true, promptState: 'done', title, authors: [{ family: 'Kim', given: 'A' }], year: 2020, doi });
    await paper(d[0], 'A study of learning with models', '10.1000/same');
    await paper(d[1], 'Another title of the same study', '10.1000/SAME');
    for (const id of d.slice(2)) await window.api.updatePaper(id, { isPaper: false, promptState: 'done' });
    const make = async (name, ids, parent = null) => {
      const c = await window.api.createCollection(name, parent);
      if (ids.length) await window.api.addToCollection(c.id, ids);
      return c.id;
    };
    const c = {
      spaced: await make('AI 교육', [d[0]]),
      joined: await make('ai교육', [d[1], d[2]]),
      cpp: await make('C++', []),
      csharp: await make('C#', []),
      typoA: await make('교육학', []),
      typoB: await make('교욱학', []),
      one: await make('가', []),
      two: await make('나', []),
      many: await make('읽을 것', d.slice(0, 5)),
      most: await make('학위논문 자료', d.slice(0, 4)),
      pairA: await make('두 편 모음', d.slice(4, 6)),
      pairB: await make('발표 준비용', d.slice(4, 6)),
      far: await make('전혀 다른 것', [d[0], d[4], d[5]]),
    };
    c.child = await make('하위', [d[3]], c.joined);
    return { d, c };
  }, files);
  const { c, d } = made;
  const names = (list) => list.filter((i) => i.kind !== 'paper').map((i) => `${i.kind}:${[i.a.name, i.b.name].sort().join('/')}`);
  const run = (w, force) => w.win.evaluate((f) => window.api.runCollectionCheck(f), force);
  let r = await run(x, true);
  const got = names(r.issues);
  const has = (kind, ...pair) => got.includes(`${kind}:${pair.sort().join('/')}`);
  check('띄어쓰기·대소문자만 다른 이름은 같은 이름', has('name', 'AI 교육', 'ai교육'), got.join(' | '));
  check('세 글자 이름도 한 글자만 다르면 찾음', has('name', '교육학', '교욱학'));
  check('기호가 다른 이름(C++·C#)은 같은 이름이 아님', !has('name', 'C++', 'C#'));
  check('한 글자짜리 이름끼리는 보지 않음', !has('name', '가', '나'));
  check('담긴 문서가 80% 이상 같으면 찾음 (5편 중 4편)', has('overlap', '읽을 것', '학위논문 자료'));
  check('2편짜리끼리는 모두 같아도 보지 않음', !has('overlap', '두 편 모음', '발표 준비용'));
  check('그 밖의 쌍은 없음', got.length === 3, got.join(' | '));
  const papers = r.issues.filter((i) => i.kind === 'paper');
  check('같은 논문도 함께 알림', papers.length === 1 && papers[0].docs.map((p) => p.docId).sort().join() === [d[0], d[1]].sort().join());

  // ---- 2. 하루에 한 번 ----
  check('점검한 지 하루가 안 지났으면 하지 않음', !(await run(x, false)).ran);
  const before = await x.win.evaluate(async () => JSON.stringify([await window.api.listCollections(), (await window.api.listLibrary()).map((i) => [i.doc.id, i.collectionIds])]));
  await x.app.close();

  // 하루가 지난 것처럼: 라이브러리 파일의 마지막 점검 시각을 이틀 전으로
  const initSqlJs = require('sql.js');
  const dbFile = path.join(work, 'data', 'library.sqlite');
  const SQL = await initSqlJs();
  const edit = (sql, params) => {
    const db = new SQL.Database(fs.readFileSync(dbFile));
    db.run(sql, params);
    fs.writeFileSync(dbFile, Buffer.from(db.export()));
    db.close();
  };
  const twoDaysAgo = () => edit("UPDATE settings SET value = ? WHERE key = 'collCheckAt'", [new Date(Date.now() - 2 * 86400000).toISOString()]);

  // ---- 3. 켤 때 알림 → 목록 창 ----
  twoDaysAgo();
  x = await launch();
  check('하루가 지났으면 켠 뒤 알림', await toastSeen(x, 15000));
  const after = await x.win.evaluate(async () => JSON.stringify([await window.api.listCollections(), (await window.api.listLibrary()).map((i) => [i.doc.id, i.collectionIds])]));
  check('저절로 합치거나 지우지 않음', after === before);
  await x.win.click('.toast button.primary:has-text("살펴보기")');
  await x.win.waitForSelector('#collcheck-dialog[open]');
  const items = () => x.win.locator('#collcheck-dialog .cck-list li[data-n]');
  check('목록 창에 네 가지', (await items().count()) === 4, String(await items().count()));
  check('같은 논문에는 [합치기]가 없고 [라이브러리에서 보기]', (await items().filter({ hasText: '같은 논문' }).locator('[data-cck=merge]').count()) === 0 && (await items().filter({ hasText: '같은 논문' }).locator('[data-cck=show]').count()) === 1);
  if (process.env.SUMMARY_SHOTS) await x.win.screenshot({ path: path.join(process.env.SUMMARY_SHOTS, 'collcheck.png') });

  // ---- 4. 다시 알리지 않기 ----
  await items().filter({ hasText: '교욱학' }).locator('[data-cck=dismiss]').click();
  check('[다시 알리지 않기]를 누르면 목록에서 빠짐', await x.until(() => document.querySelectorAll('#collcheck-dialog .cck-list li[data-n]').length === 3));

  // ---- 5. 합치기 (취소 → 남길 쪽 고르기) ----
  const mergeBtn = () => items().filter({ hasText: 'ai교육' }).locator('[data-cck=merge]');
  await mergeBtn().click();
  await x.win.click('#app-dialog[open] button[value=cancel]');
  await x.win.waitForTimeout(300);
  check('합치기를 취소하면 아무것도 바뀌지 않음', (await x.win.evaluate(() => window.api.listCollections())).length === JSON.parse(before)[0].length);
  await mergeBtn().click();
  await x.win.waitForSelector('#app-dialog[open]');
  await x.win.locator('#app-dialog[open] button').filter({ hasText: '"AI 교육"' }).click();
  check('합친 뒤 목록을 다시 점검', await x.until(() => ![...document.querySelectorAll('#collcheck-dialog li')].some((l) => l.textContent.includes('ai교육'))));
  const state = await x.win.evaluate(async () => ({ colls: await window.api.listCollections(), lib: (await window.api.listLibrary()).map((i) => [i.doc.id, i.collectionIds]) }));
  const inKept = state.lib.filter(([, l]) => l.includes(c.spaced)).map(([id]) => id).sort();
  check('문서는 남긴 컬렉션으로, 다른 쪽은 없어짐', !state.colls.some((k) => k.id === c.joined) && inKept.join() === [d[0], d[1], d[2]].sort().join());
  check('하위 컬렉션과 그 문서도 남긴 쪽으로', state.colls.find((k) => k.id === c.child)?.parentId === c.spaced && state.lib.find(([id]) => id === d[3])[1].includes(c.child));
  check('PDF 파일은 그대로', files.every((f) => fs.existsSync(f)) && state.lib.length === 6);

  // 남길 쪽이 지울 쪽의 아래에 있어도 함께 지워지지 않음
  const nested = await x.win.evaluate(async (id) => {
    const up = await window.api.createCollection('윗단계', null);
    const mid = await window.api.createCollection('가운데', up.id);
    const low = await window.api.createCollection('아랫단계', mid.id);
    await window.api.addToCollection(low.id, [id]);
    await window.api.mergeCollections(up.id, low.id);
    const all = await window.api.listCollections();
    return { up: all.some((k) => k.id === up.id), mid: all.some((k) => k.id === mid.id), low: all.some((k) => k.id === low.id), doc: (await window.api.listLibrary()).find((i) => i.doc.id === id).collectionIds.includes(low.id) };
  }, d[5]);
  check('아래에 있는 컬렉션을 남겨도 함께 지워지지 않음', !nested.up && nested.mid && nested.low && nested.doc, JSON.stringify(nested));

  // ---- 6. 폴더 컬렉션은 합칠 수 없음 ----
  const linkedDir = path.join(work, '연결폴더');
  fs.mkdirSync(linkedDir, { recursive: true });
  const refused = await x.win.evaluate(
    async ([dir, into]) => {
      const c = await window.api.linkCollectionFolder(null, dir, true);
      const tries = [];
      for (const [a, b] of [[c.id, into], [into, c.id]]) tries.push(await window.api.mergeCollections(a, b).then(() => '합쳐짐', (e) => e.message));
      return tries;
    },
    [linkedDir, c.far],
  );
  check('폴더 컬렉션은 어느 쪽으로도 합치지 않음', refused.every((m) => /합칠 수 없습니다/.test(m)), refused.join(' | '));

  // ---- 7. 같은 논문 → 라이브러리의 "중복 의심" ----
  await items().filter({ hasText: '같은 논문' }).locator('[data-cck=show]').click();
  check('[라이브러리에서 보기]: "중복 의심" 두 편', await x.until(() => !document.getElementById('collcheck-dialog').open && document.querySelectorAll('#home [data-id]').length >= 2 && !!document.querySelector('#lib-tree [data-node=dups].selected')));

  // ---- 8. 지금 점검하기, 다시 켠 뒤 ----
  await x.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'settings'));
  await x.win.waitForSelector('#settings-dialog[open]');
  await x.win.click('#settings-dialog [data-act=coll-check-now]');
  await x.win.waitForSelector('#collcheck-dialog[open]');
  check('설정의 [지금 점검하기]는 하루가 안 지나도 점검', (await items().count()) >= 1);
  await x.win.click('#collcheck-dialog button[value=close]');
  await x.win.uncheck('#settings-dialog [name=collectionCheck]');
  await x.until(async () => (await window.api.getSettings()).collectionCheck === false);
  await x.app.close();
  twoDaysAgo();
  x = await launch();
  await x.win.waitForTimeout(6500);
  check('설정에서 끄면 하루가 지나도 알리지 않음', !(await toastSeen(x, 300)) && !(await run(x, false)).ran);
  r = await run(x, true);
  check('다시 켜도 [다시 알리지 않기]가 남아 있음', !names(r.issues).some((k) => k.includes('교욱학')), names(r.issues).join(' | '));
  await x.app.close();

  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
