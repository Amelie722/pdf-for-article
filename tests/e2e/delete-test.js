// 라이브러리에서 삭제·컬렉션 칩·일반 문서 컬렉션·서지 창 컬렉션
// - 삭제는 기록을 숨기기만 한다: 되돌리기(Ctrl+Z), 같은 PDF를 다시 넣으면 하이라이트·컬렉션과 함께 되살아남
// - "PDF 파일도 휴지통으로"는 시험에서는 가짜 휴지통 폴더로 (내 휴지통을 어지르지 않게)
// - 목록·카드의 컬렉션 칩: 컬렉션마다 버튼, 많으면 +N, 누르면 그 컬렉션으로, 이름 변경·빼기가 바로 반영
// - 논문이 아닌 문서도 서지 창에서 컬렉션을 고르고 새로 만들어 넣을 수 있음
// 창은 화면 밖·투명·포커스 없음으로 띄우고(PAPER_READER_HIDDEN_WINDOW), 정말 안 보이는지 먼저 확인한 뒤에만 시험한다.
// 실행: node tests/e2e/delete-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const dataDir = path.join(work, 'data');
const docs = path.join(work, 'docs');
const trash = path.join(work, 'fake-trash');
fs.mkdirSync(docs, { recursive: true });
for (const f of ['nature14539.pdf', 'receipt.pdf']) fs.copyFileSync(path.join(fixtures, f), path.join(docs, f));
const paperPdf = path.join(docs, 'nature14539.pdf');
const plainPdf = path.join(docs, 'receipt.pdf');

(async () => {
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: dataDir, PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_TRASH: trash, PAPER_READER_FAKE_CLAUDE: '1' },
  });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await win.waitForSelector('#lib-table', { state: 'attached' });

  // ---- 창이 정말 안 보이는지: 모든 화면 밖, 투명, 포커스 없음. 아니면 바로 끝낸다 ----
  const vis = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const b = w.getBounds();
    const onScreen = screen.getAllDisplays().some((d) => {
      const a = d.bounds;
      return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y;
    });
    return { onScreen, opacity: w.getOpacity(), focused: w.isFocused(), focusable: w.isFocusable(), bounds: b };
  });
  const hidden = !vis.onScreen && vis.opacity === 0 && !vis.focused && !vis.focusable;
  check('시험 창이 화면에 안 보이고 포커스를 받지 않음', hidden, JSON.stringify(vis));
  if (!hidden) {
    await app.close();
    console.log('창이 보일 수 있어 시험을 멈췄습니다.');
    process.exit(1);
  }

  const until = async (fn, arg, tries = 40) => {
    for (let k = 0; k < tries; k++) {
      if (await win.evaluate(fn, arg)) return true;
      await win.waitForTimeout(150);
    }
    return false;
  };
  const lib = () => win.evaluate(() => window.api.listLibrary());

  // 문서 두 개 넣기 (DB에만: 화면 열기 없이). 일반 문서(영수증)는 논문 판정 기록이 없는 상태
  const [paperId, plainId] = await win.evaluate(async (ps) => [(await window.api.openPath(ps[0])).doc.id, (await window.api.openPath(ps[1])).doc.id], [paperPdf, plainPdf]);
  // 컬렉션 4개, 논문은 4곳 모두에, 메모 하나
  const ids = await win.evaluate(async ([pid]) => {
    const out = [];
    for (const n of ['가 선행연구', '나 방법론', '다 이론', '라 도구']) {
      const c = await window.api.createCollection(n, null);
      await window.api.addToCollection(c.id, [pid]);
      out.push(c.id);
    }
    await window.api.addAnnotation({ docId: pid, page: 1, kind: 'highlight', color: '#ffd54f', text: '핵심 문장', note: '시험 메모', rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.02 }] });
    return out;
  }, [paperId]);
  // 화면 목록을 다시 읽게: 메뉴의 '라이브러리로'(홈) 명령 → 문서 닫힘 → 목록 다시 읽기
  await win.evaluate(() => localStorage.setItem('library.view', 'list'));
  await win.click('[data-view-mode=list]');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'home'));
  const rowSel = (id) => `#lib-table tbody tr[data-id="${id}"]`;
  await win.waitForSelector(`${rowSel(paperId)} .coll-chip`);

  // ---- 2. 컬렉션 칩 ----
  const chipTexts = () => win.locator(`${rowSel(paperId)} .coll-cell .coll-chip`).allTextContents();
  let chips = await chipTexts();
  check('목록 컬렉션 열: 많으면 2개 + "+2"', chips.length === 3 && chips[2] === '+2', chips.join('|'));
  await win.click(`${rowSel(paperId)} [data-chips-more]`);
  chips = await chipTexts();
  check('"+N"을 누르면 모두 펼침', chips.length === 4 && !chips.some((t) => t.startsWith('+')), chips.join('|'));
  check('컬렉션이 없는 문서는 칸이 비어 있음', (await win.locator(`${rowSel(plainId)} .coll-chip`).count()) === 0);
  await win.click(`${rowSel(paperId)} .coll-chip[data-goto="${ids[1]}"]`);
  check('칩을 누르면 그 컬렉션으로 이동', (await win.textContent('#lib-title')) === '나 방법론' && (await win.evaluate(() => document.body.dataset.view)) === 'home');
  // 이름 변경 → 칩이 바로 바뀜
  await win.click('[data-lib=rename]');
  await win.fill('#text-dialog input', '나 연구방법');
  await win.click('#text-dialog button[value=save]');
  await win.waitForTimeout(400);
  chips = await chipTexts();
  check('컬렉션 이름 변경이 칩에 바로 반영', chips.includes('나 연구방법') && !chips.includes('나 방법론'), chips.join('|'));
  // 이 컬렉션에서 빼기(메뉴) → 칩에서 빠짐. 메뉴에는 빼기와 라이브러리 삭제가 따로 있음
  await win.locator(rowSel(paperId)).click({ button: 'right' });
  const menuText = await win.textContent('#ctx-menu');
  check('메뉴: "컬렉션에서 빼기"와 "라이브러리에서 삭제"가 따로', /에서 빼기/.test(menuText) && /라이브러리에서 삭제/.test(menuText));
  await win.click('#ctx-menu [data-menu=unlink]');
  await win.waitForTimeout(400);
  await win.click('#lib-tree [data-node=all]');
  chips = await chipTexts();
  check('컬렉션에서 빼면 칩에서 바로 빠짐 (라이브러리에는 남음)', !chips.some((t) => /나 /.test(t)) && (await win.locator(rowSel(paperId)).count()) === 1, chips.join('|'));
  // 카드에도 칩
  await win.click('[data-view-mode=cards]');
  const cardChips = await win.locator(`#lib-cards [data-id="${paperId}"] .coll-chip`).count();
  check('카드에도 컬렉션 칩', cardChips === 3, String(cardChips));
  await win.click('[data-view-mode=list]');

  // ---- 1. 라이브러리에서 삭제 ----
  await win.click(rowSel(paperId));
  check('선택하면 [라이브러리에서 삭제] 버튼이 보임', await win.isVisible('#lib-delete'));
  await win.click('#lib-delete');
  await win.waitForSelector('#app-dialog[open]');
  const msg = await win.textContent('#app-dialog');
  check('확인 창: 대상과 딸린 메모 수', /라이브러리에서 삭제/.test(msg) && /메모 1개/.test(msg) && /휴지통/.test(msg), msg.replace(/\s+/g, ' ').slice(0, 200));
  check('확인 창: 파일 휴지통 체크는 기본 꺼짐', !(await win.isChecked('#app-dialog [name=app-check]')));
  await win.click('#app-dialog button[value=ok]');
  await win.waitForTimeout(500);
  check('삭제하면 목록에서 사라짐', (await win.locator(rowSel(paperId)).count()) === 0);
  check('PDF 파일은 그대로', fs.existsSync(paperPdf));
  check('삭제 알림에 되돌리기', /되돌리기/.test(await win.textContent('#toasts')));
  const memoGone = await win.evaluate(async (id) => !(await window.api.listAllAnnotations()).some((a) => a.docId === id), paperId);
  check('삭제한 문서의 메모는 메모 모음에서도 숨김', memoGone);
  await win.click('#lib-title'); // 입력 칸이 아닌 곳
  await win.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await win.keyboard.press('Control+z');
  await win.waitForSelector(rowSel(paperId), { timeout: 5000 }).catch(() => {});
  let it = (await lib()).find((i) => i.doc.id === paperId);
  check('Ctrl+Z로 되살림: 메모·컬렉션도 그대로', !!it && it.noteCount === 1 && it.collectionIds.length === 3, JSON.stringify(it && { n: it.noteCount, c: it.collectionIds.length }));

  // 파일도 휴지통으로
  await win.click(rowSel(paperId));
  await win.click('#lib-delete');
  await win.waitForSelector('#app-dialog[open]');
  await win.check('#app-dialog [name=app-check]');
  await win.click('#app-dialog button[value=ok]');
  await win.waitForTimeout(600);
  check('"PDF 파일도 휴지통으로": 파일이 휴지통으로 감', !fs.existsSync(paperPdf) && fs.existsSync(path.join(trash, 'nature14539.pdf')));
  // 같은 PDF를 다시 넣으면 기록이 되살아남
  const back = path.join(work, 'again.pdf');
  fs.copyFileSync(path.join(trash, 'nature14539.pdf'), back);
  await win.evaluate((p) => window.api.openPath(p), back);
  it = (await lib()).find((i) => i.doc.id === paperId);
  check('같은 PDF를 다시 넣으면 메모·컬렉션과 함께 되살아남', !!it && it.noteCount === 1 && it.collectionIds.length === 3 && it.doc.path === back, JSON.stringify(it && { n: it.noteCount, c: it.collectionIds.length }));

  // ---- 3·4. 일반 문서도 서지 창에서 컬렉션 고르기·새로 만들기 ----
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), plainPdf);
  await until(() => document.body.dataset.view === 'reader');
  await win.waitForTimeout(1200);
  check('일반 문서는 서지 창이 저절로 뜨지 않음', !(await win.isVisible('#paper-dialog[open]')));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'paper-info'));
  await win.waitForSelector('#paper-dialog[open]');
  check('일반 문서도 서지 창에 컬렉션 영역', await win.isVisible('#paper-dialog .pd-coll-chips .sug-chip[data-cid]'));
  check('일반 문서는 서지·파일 정리 칸을 접음', !(await win.isVisible('#paper-dialog .pd-files')));
  await win.click(`#paper-dialog .pd-coll-chips [data-cid="${ids[0]}"]`);
  await win.waitForTimeout(300);
  check('있는 컬렉션 눌러 넣기 (선택 표시)', /on/.test(await win.getAttribute(`#paper-dialog .pd-coll-chips [data-cid="${ids[0]}"]`, 'class')));
  await win.fill('#paper-dialog [name=newColl]', '마 행정 서류');
  await win.press('#paper-dialog [name=newColl]', 'Enter');
  await win.waitForTimeout(500);
  check('Enter로 새 컬렉션 만들어 넣어도 창은 그대로', await win.isVisible('#paper-dialog[open]'));
  const pc = await win.textContent('#paper-dialog .pd-colls');
  check('새 컬렉션 만들어 바로 넣기', /마 행정 서류/.test(pc) && /가 선행연구/.test(pc), pc);
  // 추천(가짜 Claude)도 일반 문서에서 쓸 수 있음
  await win.click('#paper-dialog [data-act=suggest]');
  await until(() => !document.querySelector('#paper-dialog [data-act=suggest]').disabled);
  check('일반 문서도 추천받기 가능 (오류 없음)', !/err/.test(await win.getAttribute('#paper-dialog .pd-suggest-status', 'class')), await win.textContent('#paper-dialog .pd-suggest-status'));
  // 칸에서 Enter를 눌러도 서지 창이 [나중에]로 조용히 닫히지 않음 (첫 번째 버튼이 눌리던 문제)
  await win.focus('#paper-dialog [name=isPaper]');
  await win.keyboard.press('Enter');
  await win.waitForTimeout(300);
  check('서지 창: 체크 상자에서 Enter → 창이 닫히지 않음', await win.isVisible('#paper-dialog[open]'));
  await win.click('#paper-dialog button[value=later]');
  await win.waitForTimeout(300);
  await win.click('[data-cmd=home]');
  await until(() => document.body.dataset.view === 'home');
  await win.waitForSelector(rowSel(plainId));
  const plainChips = await win.locator(`${rowSel(plainId)} .coll-chip`).allTextContents();
  check('서지 창에서 바꾼 컬렉션이 목록 칩에 반영', plainChips.includes('가 선행연구') && plainChips.includes('마 행정 서류'), plainChips.join('|'));
  check('일반 문서는 "문서" 표시로 구분', /문서/.test(await win.textContent(`${rowSel(plainId)} .tag-doc`)));
  const treeHas = await win.evaluate(() => [...document.querySelectorAll('#lib-tree .name')].some((n) => /마 행정 서류/.test(n.textContent)));
  check('왼쪽 컬렉션 목록에도 바로 반영', treeHas);
  await win.click(`#lib-tree [data-node]:has-text("마 행정 서류")`);
  check('그 컬렉션에서 일반 문서가 보임', (await win.locator(rowSel(plainId)).count()) === 1);

  // ---- 컬렉션 이름 창: 이름을 쓰고 Enter → 만들어짐 (전에는 [취소]가 눌려 조용히 아무것도 안 됨) ----
  const nColl = async () => (await win.evaluate(() => window.api.listCollections())).length;
  const before = await nColl();
  await win.click('[data-lib=new]');
  await win.fill('#text-dialog input', '엔터로 만든 컬렉션');
  await win.press('#text-dialog input', 'Enter');
  await win.waitForTimeout(500);
  const treeNames = await win.evaluate(() => [...document.querySelectorAll('#lib-tree .name')].map((n) => n.textContent));
  check('이름 창에서 Enter로 컬렉션 만들기', (await nColl()) === before + 1 && treeNames.some((t) => /엔터로 만든 컬렉션/.test(t)), `${before} → ${await nColl()}`);
  await win.click('[data-lib=new]');
  await win.fill('#text-dialog input', '취소할 이름');
  await win.press('#text-dialog input', 'Escape');
  await win.waitForTimeout(300);
  check('Esc는 취소', (await nColl()) === before + 1);

  // ---- 저장(파일 쓰기) 뒤에도 컬렉션을 지우면 소속 정보가 함께 지워짐 (sql.js가 외래 키 검사를 끄던 문제) ----
  const fkOk = await win.evaluate(async (id) => {
    const c = await window.api.createCollection('지울 컬렉션', null);
    const sub = await window.api.createCollection('지울 하위', c.id);
    await window.api.addToCollection(c.id, [id]);
    await window.api.addToCollection(sub.id, [id]);
    await new Promise((r) => setTimeout(r, 1200)); // 저장이 한 번 일어난 뒤
    await window.api.deleteCollection(c.id);
    const it = (await window.api.listLibrary()).find((i) => i.doc.id === id);
    const colls = await window.api.listCollections();
    return !it.collectionIds.includes(c.id) && !it.collectionIds.includes(sub.id) && !colls.some((x) => x.id === sub.id);
  }, plainId);
  check('저장 뒤 컬렉션 삭제: 소속 정보·하위 컬렉션도 함께 지워짐', fkOk);

  await app.close();
  const ok = results.every(Boolean);
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
