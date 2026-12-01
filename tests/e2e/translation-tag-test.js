// 영어 논문의 번역 여부 표시: 언어 판별(영문 초록·영어 참고문헌이 많은 한글 논문은 한국어), 번역 안 됨·번역 중 n/m쪽·멈춤·번역됨·파일 없음이
// 실제 상태대로 바로 바뀌는지, 누르면 나란히 보기 또는 번역 창(바로 시작하지 않음), 거르기·정렬, [표까지 다시 번역], 번역 중에 꺼진 앱.
// 번역은 가짜. 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/translation-tag-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { _electron: electron } = require('playwright-core');
const { PDFDocument } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
const data = path.join(work, 'data');
fs.mkdirSync(docs, { recursive: true });
const file = (n) => path.join(docs, n);
for (const [from, to] of [['nature14539.pdf', 'en.pdf'], ['ijaseit.pdf', 'en2.pdf'], ['다운로드_123.pdf', 'ko.pdf'], ['dense.pdf', 'endoc.pdf']]) fs.copyFileSync(path.join(fixtures, from), file(to));

/** 첫 쪽은 영문 초록뿐, 본문은 한글, 뒤쪽은 영어 참고문헌인 한글 논문 */
async function makeMixed() {
  const d = await PDFDocument.create();
  d.registerFontkit(fontkit);
  const font = await d.embedFont(fs.readFileSync('C:/Windows/Fonts/malgun.ttf'), { subset: true });
  const page = (line, n) => {
    const p = d.addPage([595, 842]);
    for (let k = 0; k < n; k++) p.drawText(line(k), { x: 50, y: 790 - k * 18, size: 10, font });
  };
  page((k) => `This study examined how generative AI tools support learning in class ${k}.`, 30);
  for (let i = 0; i < 2; i++) page((k) => `본 연구는 생성형 인공지능을 수업에 활용하는 방안을 탐색하고 그 효과를 분석하였다 ${k}`, 35);
  for (let i = 0; i < 2; i++) page((k) => `Smith, J. (20${10 + k}). Learning with artificial intelligence in schools. Journal ${k}.`, 35);
  fs.writeFileSync(file('mixed.pdf'), await d.save());
}

const launch = async () => {
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: data, PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_FAKE_TRANSLATE: '1' },
  });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => check('화면 오류 없음', false, e.message));
  const vis = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const b = w.getBounds();
    const onScreen = screen.getAllDisplays().some(({ bounds: s }) => b.x < s.x + s.width && b.x + b.width > s.x && b.y < s.y + s.height && b.y + b.height > s.y);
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
  const home = async () => {
    await send('menu:command', 'home');
    await until(() => document.body.dataset.view === 'home');
    await win.waitForTimeout(500);
  };
  /** 목록의 번역 칸 글 (표시가 없으면 '') */
  const tag = (id) => win.evaluate((x) => document.querySelector(`#lib-table tr[data-id="${x}"] .tr-cell`)?.textContent.trim() ?? '(줄 없음)', id);
  const tagIs = (id, re, ms) => until(([x, r]) => new RegExp(r).test(document.querySelector(`#lib-table tr[data-id="${x}"] .tr-cell`)?.textContent.trim() ?? ''), [id, re.source], ms);
  const clickTag = async (id) => {
    await win.click(`#lib-table [data-tr="${id}"]`);
    return until(() => document.body.dataset.view === 'reader');
  };
  const info = (id) => win.evaluate((x) => window.api.translationInfo(x), id);
  return { app, win, until, home, tag, tagIs, clickTag, info };
};

(async () => {
  await makeMixed();
  let t = await launch();
  let { app, win } = t;
  const ids = await win.evaluate(async (list) => {
    const out = {};
    for (const [k, p, isPaper] of list) {
      const { doc } = await window.api.openPath(p);
      await window.api.updatePaper(doc.id, { isPaper, confirmed: true, promptState: 'done', title: `${k} paper`, authors: [{ family: k, given: 'A' }], year: 2024, journal: 'Journal of Tests' });
      out[k] = doc.id;
    }
    window.dispatchEvent(new CustomEvent('app:command', { detail: 'markdown-run' }));
    return out;
  }, [['en', file('en.pdf'), true], ['en2', file('en2.pdf'), true], ['ko', file('ko.pdf'), true], ['mixed', file('mixed.pdf'), true], ['endoc', file('endoc.pdf'), false]]);
  await t.until(async () => (await window.api.markdownPending()).length === 0);
  await win.click('[data-view-mode=list]');
  await t.home();

  // ---- 언어 판별과 표시 대상 ----
  const langs = await win.evaluate(async () => Object.fromEntries((await window.api.listLibrary()).map((i) => [i.doc.fileName, i.language])));
  check('언어 판별: 영어 2편, 한글 논문, 영문 초록만 있는 첫 쪽·영어 참고문헌이 많은 한글 논문도 한국어',
    langs['en.pdf'] === 'foreign' && langs['en2.pdf'] === 'foreign' && langs['ko.pdf'] === 'ko' && langs['mixed.pdf'] === 'ko', JSON.stringify(langs));
  const all = {};
  for (const [k, id] of Object.entries(ids)) all[k] = await t.tag(id);
  check('목록: 영어 논문만 "번역 안 됨", 한글 논문·일반 문서(영어)는 표시 없음', all.en === '번역 안 됨' && all.en2 === '번역 안 됨' && !all.ko && !all.mixed && !all.endoc, JSON.stringify(all));
  await win.click('[data-view-mode=cards]');
  const cards = await win.evaluate((x) => Object.fromEntries(Object.entries(x).map(([k, id]) => [k, document.querySelector(`#lib-cards [data-id="${id}"] .tr-tag`)?.textContent ?? ''])), ids);
  check('카드도 같음', cards.en === '번역 안 됨' && cards.en2 === '번역 안 됨' && !cards.ko && !cards.mixed && !cards.endoc, JSON.stringify(cards));
  await win.click('[data-view-mode=list]');

  // ---- 번역 안 됨을 누르면: 번역 창만, 시작하지 않음 ----
  await win.evaluate((id) => localStorage.setItem(`reader.split.${id}`, 'orig'), ids.en);
  check('"번역 안 됨"을 누르면 논문이 열리고 번역 창이 뜸', (await t.clickTag(ids.en)) && (await win.waitForSelector('#translate-dialog[open] [data-act=prepare]').then(() => true, () => false)));
  await win.waitForTimeout(800);
  const before = await t.info(ids.en);
  check('누른 것만으로는 용어집도 번역도 시작하지 않음 / 문서 화면 버튼은 "번역본 만들기", 보기 전환은 숨김', before.status === 'none' && !before.live && (await win.textContent('#btn-translate .lbl')) === '번역본 만들기' && (await win.isHidden('.split-toggle')), before.status);
  await win.check('#translate-dialog [name=reviewFirst]'); // 용어집을 확인하는 흐름
  await win.click('#translate-dialog [data-act=prepare]');
  await t.until(() => !!document.querySelector('#translate-dialog [name=glossary]'));
  check('시작 전에 기존 예상(쪽·시간·사용량) 확인 창을 거침', /쪽 · 약 \d+분/.test(await win.textContent('#translate-dialog .tr-estimate')), await win.textContent('#translate-dialog .tr-estimate'));
  await t.home();
  check('용어집만 만든 상태는 "용어집 확인 필요"', await t.tagIs(ids.en, /^용어집 확인 필요$/, 5000), await t.tag(ids.en));

  // ---- 번역 중 → 번역됨 (라이브러리에서 지켜보기) ----
  await t.clickTag(ids.en);
  await win.waitForSelector('#translate-dialog[open] [data-act=start]');
  await win.click('#translate-dialog [data-act=start]');
  await t.home();
  const seen = [];
  for (const end = Date.now() + 60000; Date.now() < end; await win.waitForTimeout(80)) {
    const x = await t.tag(ids.en);
    if (seen[seen.length - 1] !== x) seen.push(x);
    if (x === '✓ 번역됨') break;
  }
  check('번역하는 동안 "번역 중 n/m쪽"이 저절로 늘고, 끝나면 "✓ 번역됨"', seen.filter((x) => /^번역 중 \d+\/\d+쪽$/.test(x)).length >= 2 && seen[seen.length - 1] === '✓ 번역됨', seen.join(' → '));

  // ---- 멈춤 ----
  await t.clickTag(ids.en2);
  await win.waitForSelector('#translate-dialog[open] [data-act=prepare]');
  await win.check('#translate-dialog [name=reviewFirst]'); // 용어집을 확인하는 흐름
  await win.click('#translate-dialog [data-act=prepare]');
  await t.until(() => !!document.querySelector('#translate-dialog [name=glossary]'));
  await win.click('#translate-dialog [data-act=start]');
  await t.home();
  await t.tagIs(ids.en2, /번역 중 [1-9]/);
  await win.evaluate((id) => window.api.cancelTranslation(id), ids.en2);
  check('멈추면 "번역 멈춤 n/m쪽"', await t.tagIs(ids.en2, /^번역 멈춤 [1-4]\/5쪽$/), await t.tag(ids.en2));
  await win.screenshot({ path: path.join(work, 'list.png') });
  await win.click('[data-view-mode=cards]');
  await win.screenshot({ path: path.join(work, 'cards.png') });
  await win.click('[data-view-mode=list]');

  // ---- 거르기·정렬 ----
  const rows = () => win.evaluate(() => [...document.querySelectorAll('#lib-table tbody tr[data-id]')].map((r) => r.dataset.id));
  const filtered = {};
  for (const v of ['none', 'partial', 'done']) {
    await win.selectOption('#lib-tr-filter', v);
    filtered[v] = await rows();
  }
  await win.selectOption('#lib-tr-filter', '');
  check('거르기: 번역 안 된 / 덜 된 / 번역된 논문', filtered.none.length === 0 && filtered.partial.join() === ids.en2 && filtered.done.join() === ids.en, JSON.stringify(Object.values(filtered).map((x) => x.length)));
  await win.click('#lib-table th[data-sort=tr]');
  const asc = await rows();
  await win.click('#lib-table th[data-sort=tr]');
  const desc = await rows();
  check('번역 칸으로 정렬 (덜 된 것부터 ↔ 된 것부터, 표시 없는 문서는 아래)', asc[0] === ids.en2 && asc[1] === ids.en && desc[0] === ids.en && desc[1] === ids.en2);

  // ---- 누르면 나란히 보기, 멈춘 것은 이어서 할 창도 ----
  await win.evaluate((id) => localStorage.setItem(`reader.split.${id}`, 'orig'), ids.en);
  await t.clickTag(ids.en);
  check('"번역됨"을 누르면 (마지막에 원문만 보았어도) 나란히 보기, 번역 창은 안 뜸', (await t.until(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page').length > 0)) && (await win.isHidden('#translate-dialog')));
  check('문서 화면: "번역본 ✓" 버튼과 보기 전환이 보임', (await win.textContent('#btn-translate .lbl')) === '번역본 ✓' && (await win.isVisible('.split-toggle')));
  await t.home();
  await t.clickTag(ids.en2);
  check('"번역 멈춤"을 누르면 나란히 보기 + [이어서 번역] 창 (저절로 시작하지 않음)',
    (await t.until(() => document.body.dataset.split === 'both')) && (await win.waitForSelector('#translate-dialog[open] [data-act=resume]').then(() => true, () => false)) && (await t.info(ids.en2)).status === 'canceled');
  await win.evaluate(() => document.getElementById('translate-dialog').close());
  await t.home();

  // ---- 파일이 없어진 경우 ----
  const koFile = file('en(KO).pdf');
  fs.rmSync(koFile);
  await win.evaluate(() => window.dispatchEvent(new Event('focus')));
  check('앱 밖에서 번역본 파일을 지우고 앱으로 돌아오면 "번역 파일 없음"', await t.tagIs(ids.en, /^번역 파일 없음$/, 5000), await t.tag(ids.en));
  await t.clickTag(ids.en);
  const rebuilt = await t.until(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page').length > 0);
  await t.home();
  check('누르면 저장된 번역으로 다시 만들고 "✓ 번역됨"', rebuilt && fs.existsSync(koFile) && (await t.tag(ids.en)) === '✓ 번역됨', await t.tag(ids.en));
  await app.close();

  // ---- 번역 중에 앱이 꺼진 경우, 예전 방식 번역본 ([표까지 다시 번역]) : 시험용 데이터 파일을 고쳐 흉내 ----
  const SQL = await initSqlJs();
  const dbFile = path.join(data, 'library.sqlite');
  const db = new SQL.Database(fs.readFileSync(dbFile));
  db.run("UPDATE translations SET status = 'translating' WHERE doc_id = ?", [ids.en2]);
  const opts = JSON.parse(db.exec('SELECT options FROM translations WHERE doc_id = ?', [ids.en])[0].values[0][0]);
  db.run('UPDATE translations SET options = ? WHERE doc_id = ?', [JSON.stringify({ ...opts, extractVersion: 1 }), ids.en]);
  // 새로 나뉜 칸이 있는 것처럼, 예전 번역을 다시 쓸 수 없게 모두 비운다 (모든 쪽을 다시 번역)
  db.run("UPDATE translation_pages SET result = '{}' WHERE doc_id = ?", [ids.en]);
  fs.writeFileSync(dbFile, Buffer.from(db.export()));
  db.close();

  t = await launch();
  ({ app, win } = t);
  await t.until((id) => !!document.querySelector(`#lib-table tr[data-id="${id}"]`), ids.en);
  check('번역 중에 앱이 꺼졌으면 다시 켰을 때 "번역 멈춤"', /^번역 멈춤 [1-4]\/5쪽$/.test(await t.tag(ids.en2)), await t.tag(ids.en2));
  await t.clickTag(ids.en2);
  check('꺼졌던 번역도 [이어서 번역]할 수 있음', await win.waitForSelector('#translate-dialog[open] [data-act=resume]').then(() => true, () => false));
  await win.click('#translate-dialog [data-act=resume]');
  await t.home();
  check('이어서 하면 "✓ 번역됨"', await t.tagIs(ids.en2, /^✓ 번역됨$/, 60000), await t.tag(ids.en2));

  await t.clickTag(ids.en);
  await t.until(() => document.body.dataset.split === 'both');
  await win.click('#btn-translate');
  await win.click('#translate-dialog [data-act=upgrade]');
  await t.until(() => /번역 중/.test(document.querySelector('#btn-translate .lbl').textContent));
  await t.home();
  const again = await t.tag(ids.en);
  check('[표까지 다시 번역]을 하면 바로 "번역 중", 끝나면 "✓ 번역됨"', /^번역 중 \d+\/\d+쪽$/.test(again) && (await t.tagIs(ids.en, /^✓ 번역됨$/, 60000)), `${again} → ${await t.tag(ids.en)}`);

  // ---- 번역본을 지운 경우 ----
  await win.evaluate((id) => window.api.deleteTranslation(id), ids.en);
  check('번역본을 지우면 바로 "번역 안 됨"', await t.tagIs(ids.en, /^번역 안 됨$/, 5000), await t.tag(ids.en));
  await win.selectOption('#lib-tr-filter', 'none');
  const none = await win.evaluate(() => [...document.querySelectorAll('#lib-table tbody tr[data-id]')].map((r) => r.dataset.id));
  check('"번역 안 된 논문"에는 그 영어 논문만 (한글 논문·일반 문서 없음)', none.join() === ids.en, String(none.length));

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
