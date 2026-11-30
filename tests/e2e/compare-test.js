// 여러 논문에 같은 질문 (논문별 답 표): 고르기 → 예상 확인 → 논문마다 답, "언급 없음", 근거 쪽 열기,
// 논문 빼기, 멈추기·남은 칸 묻기, 저장한 표 다시 열기. Claude는 가짜 답(PAPER_READER_FAKE_CLAUDE).
// 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/compare-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
fs.mkdirSync(docs, { recursive: true });
const files = { en: 'nature14539.pdf', ko: '다운로드_123.pdf', tb: 'tables.pdf' };
for (const f of Object.values(files)) fs.copyFileSync(path.join(fixtures, f), path.join(docs, f));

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

  const ids = await win.evaluate(async (list) => {
    const out = {};
    for (const [k, p, title] of list) {
      const { doc } = await window.api.openPath(p);
      await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title, authors: [{ family: 'Kim', given: 'A' }], year: 2024 });
      out[k] = doc.id;
    }
    window.dispatchEvent(new CustomEvent('app:command', { detail: 'markdown-run' }));
    return out;
  }, [
    ['en', path.join(docs, files.en), 'Deep learning'],
    ['ko', path.join(docs, files.ko), '생성형 인공지능 수업 설계'],
    ['tb', path.join(docs, files.tb), 'Tables paper'],
  ]);
  await until(async () => (await window.api.markdownPending()).length === 0);
  await win.evaluate(() => localStorage.setItem('library.view', 'list'));
  await send('menu:command', 'home');
  await win.waitForSelector(`#lib-table tr[data-id="${ids.en}"]`);
  await win.click('[data-view-mode=list]');

  // ---- 고르기 → [선택한 논문에 질문] ----
  // 줄 한가운데에는 번역 표시 버튼이 있어 누르면 논문이 열린다 → 제목을 누른다
  await win.click(`#lib-table tr[data-id="${ids.en}"] .title`);
  await win.click(`#lib-table tr[data-id="${ids.ko}"] .title`, { modifiers: ['Control'] });
  check('버튼 이름: 선택한 논문에 질문 (2)', /선택한 논문에 질문 \(2\)/.test(await win.textContent('#lib-compare')));
  await win.click('#lib-compare');
  await win.waitForSelector('#compare:not([hidden])');
  check('질문 창에 고른 논문 2편', (await win.locator('#compare .cmp-doc').count()) === 2);

  // ---- 질문 추가 → 예상 확인 → 논문마다 답 ----
  await win.fill('#compare [name=q]', '연구 대상과 표본 수는?');
  await win.press('#compare [name=q]', 'Enter');
  await win.waitForSelector('#app-dialog[open]');
  const est = await win.textContent('#app-dialog');
  check('묻기 전에 예상 시간·사용량 확인', /2칸/.test(est) && /토큰/.test(est) && /예상/.test(est), est.replace(/\s+/g, ' ').slice(0, 160));
  await win.click('#app-dialog button[value=ok]');
  await until(() => document.querySelectorAll('#compare .cmp-ans').length >= 2);
  const answers = await win.locator('#compare .cmp-ans').allTextContents();
  check('논문마다 답이 표에 (행 = 논문)', answers.length === 2 && answers.every((a) => /시험 답/.test(a)), answers.join(' / '));
  check('답마다 근거 쪽 링크', (await win.locator('#compare .page-link[data-doc]').count()) >= 2);

  // ---- 논문에 없는 내용 → "언급 없음" ----
  await win.fill('#compare [name=q]', '논문에 없는 내용은?');
  await win.click('#compare [data-act=ask]');
  await win.waitForSelector('#app-dialog[open]');
  await win.click('#app-dialog button[value=ok]');
  await until(() => document.querySelectorAll('#compare .cmp-ans.none').length >= 2);
  check('없는 내용은 지어내지 않고 "언급 없음"', (await win.locator('#compare .cmp-ans.none').allTextContents()).every((t) => t === '언급 없음'));
  check('질문이 열로 늘어남 (질문 2개)', (await win.locator('#compare .cmp-table thead th').count()) === 3);

  // ---- 저장: 목록에 남고 다시 열림 ----
  const saved = await win.evaluate(async () => {
    const list = await window.api.compareList();
    const d = await window.api.compareGet(list[0].id);
    return { n: list.length, q: d.questions.length, done: d.cells.filter((c) => c.status === 'done').length };
  });
  check('질문과 답 표가 저장됨', saved.n === 1 && saved.q === 2 && saved.done === 4, JSON.stringify(saved));

  // ---- 논문 빼기 ----
  await win.click(`#compare [data-drop="${ids.ko}"]`);
  await win.waitForTimeout(400);
  check('× 로 논문 빼기', (await win.locator('#compare .cmp-table tbody tr').count()) === 1);

  // ---- 근거 쪽 누르면 그 논문 그 쪽이 열림 ----
  await win.click('#compare .page-link[data-doc]');
  await until(() => document.body.dataset.view === 'reader');
  await win.waitForTimeout(1500);
  check('근거 쪽을 누르면 그 논문이 열리고 근거 표시', /nature14539/.test(await win.textContent('#doc-title')) && (await win.locator('.cite-pop').count()) === 1);
  if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');
  await send('menu:command', 'home');
  await until(() => document.body.dataset.view === 'home');

  // ---- 컬렉션 전체 + 표가 의심스러운 쪽 수치에 "원문 확인" ----
  const tbMd = fs.readFileSync(path.join(docs, 'tables.md'), 'utf8');
  const firstPage = Number((tbMd.match(/<!-- p\.(\d+) -->\s*\n+[^\n[<]{20,}/) ?? [])[1] ?? 1);
  const tablePage = new RegExp(`<!-- p\\.${firstPage} -->[\\s\\S]*?(?:<!-- p\\.|$)`).exec(tbMd)?.[0].includes('자동으로 칸을 나눔');
  await win.evaluate(async (id) => {
    const c = await window.api.createCollection('비교 컬렉션', null);
    await window.api.addToCollection(c.id, [id]);
  }, ids.tb);
  await send('menu:command', 'home');
  await win.waitForSelector('#lib-tree .node:has-text("비교 컬렉션")');
  await win.click('#lib-tree .node:has-text("비교 컬렉션")');
  check('컬렉션 안에서 안 고르면: 이 컬렉션 전체에 질문', /이 컬렉션 전체에 질문 \(1\)/.test(await win.textContent('#lib-compare')));
  await win.click('#lib-compare');
  await win.waitForSelector('#compare:not([hidden])');
  await win.fill('#compare [name=q]', '표본 수는?');
  await win.press('#compare [name=q]', 'Enter');
  await win.waitForSelector('#app-dialog[open]');
  await win.click('#app-dialog button[value=ok]');
  await until(() => document.querySelectorAll('#compare .cmp-ans').length >= 1);
  const hasVerify = (await win.locator('#compare .mini-tag.warn').count()) > 0;
  check('자동으로 나눈 표가 있는 쪽의 수치에는 "원문 확인" (없으면 표시 안 함)', hasVerify === !!tablePage, `표 쪽=${!!tablePage}, 표시=${hasVerify}`);

  // ---- 멈추기 → 남은 칸 묻기 ----
  await win.evaluate(async (all) => {
    const list = await window.api.compareList();
    await window.api.compareSetDocs(list[0].id, all);
  }, [ids.tb, ids.en, ids.ko]);
  await win.selectOption('#compare [name=session]', { index: 0 });
  await win.waitForTimeout(400);
  await win.fill('#compare [name=q]', '사용한 도구는?');
  await win.click('#compare [data-act=ask]');
  await win.waitForSelector('#app-dialog[open]');
  await win.click('#app-dialog button[value=ok]');
  await until(() => !document.querySelector('#compare [data-act=cancel]').hidden);
  await win.click('#compare [data-act=cancel]');
  await until(() => document.querySelector('#compare [data-act=cancel]').hidden);
  const afterCancel = await win.evaluate(async () => {
    const list = await window.api.compareList();
    const d = await window.api.compareGet(list[0].id);
    const q = d.questions[d.questions.length - 1];
    return d.cells.filter((c) => c.questionId === q.id && c.status === 'done').length;
  });
  check('[멈추기]로 중간에 멈춤', afterCancel < 3, `${afterCancel}/3`);
  await win.click('#compare [data-act=rest]');
  await win.waitForSelector('#app-dialog[open]');
  await win.click('#app-dialog button[value=ok]');
  const finished = await until(async () => {
    const list = await window.api.compareList();
    const d = await window.api.compareGet(list[0].id);
    return d.cells.length > 0 && d.cells.every((c) => c.status === 'done');
  });
  check('[남은 칸 묻기]로 나머지를 마저 채움', finished);
  await win.click('#compare [data-act=close]');

  // ---- 서지를 [적용]하지 않은 문서: 물을 때 처음 글로 바꾸고, PDF 옆에는 MD를 만들지 않는다 ----
  for (const f of ['ijaseit.pdf', 'kace.pdf']) fs.copyFileSync(path.join(fixtures, f), path.join(docs, f));
  const [asked, idle] = await win.evaluate(async (list) => Promise.all(list.map(async (p) => (await window.api.openPath(p)).doc.id)), ['ijaseit.pdf', 'kace.pdf'].map((f) => path.join(docs, f)));
  await send('menu:command', 'home');
  await win.click('#lib-tree [data-node=all]');
  await win.waitForSelector(`#lib-table tr[data-id="${asked}"]`);
  await win.waitForTimeout(4500);
  const mdOf = (id) => win.evaluate(async (x) => (await window.api.listLibrary()).find((i) => i.doc.id === x).markdown, id);
  check('적용하지 않은 문서는 저절로 MD를 만들지 않음', (await mdOf(asked)) === null && !fs.existsSync(path.join(docs, 'ijaseit.md')));
  await win.click(`#lib-table tr[data-id="${asked}"] .title`);
  await win.click('#lib-compare');
  await win.waitForSelector('#compare:not([hidden])');
  check('아직 안 만든 것을 오류로 보이지 않음', (await win.locator('#compare .cmp-doc').count()) === 1 && (await win.locator('#compare .cmp-doc.warn').count()) === 0 && !/MD 없음/.test(await win.textContent('#compare .cmp-docs')));
  await win.fill('#compare [name=q]', '주요 결과는?');
  await win.press('#compare [name=q]', 'Enter');
  await win.waitForSelector('#app-dialog[open]');
  await win.click('#app-dialog button[value=ok]');
  const answered = await until(() => document.querySelectorAll('#compare .cmp-ans').length === 1);
  const made = await mdOf(asked);
  check('물으면 글로 바꾼 뒤 답을 채움', answered && made?.status === 'ok');
  check('그 MD는 앱 데이터 폴더에만 있고, 고르지 않은 문서는 만들지 않음', !!made?.path.startsWith(path.join(work, 'data')) && !fs.existsSync(path.join(docs, 'ijaseit.md')) && (await mdOf(idle)) === null, made?.path);

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
