// 본문에서 찾기 (Ctrl+F): 모든 쪽 세기·이동, 아직 안 그린 쪽, 확대해도 표시가 글자 위에, 줄 끝 하이픈·줄바꿈·한글 빈칸,
// 엉뚱한 낱말 속은 안 잡힘, 한글 조합 중 Enter, 뒤로 가기 한 번, 없음·스캔본 안내, 나란히 보기(원문·한국어, 덮인 원문 제외).
// 번역은 가짜. 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/find-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>
// 켜 둔 앱의 dist를 건드리지 않으려면 다른 곳에 빌드하고(PAPER_READER_DIST) PAPER_READER_APP_DIR로 그 앱 폴더를 준다.
const { _electron: electron } = require('playwright-core');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
fs.mkdirSync(docs, { recursive: true });
const main = path.join(docs, 'find.pdf');
const scan = path.join(docs, 'scan.pdf');
const dense = path.join(docs, 'dense.pdf');
fs.copyFileSync(path.join(fixtures, 'dense.pdf'), dense);

async function makePdfs() {
  const d = await PDFDocument.create();
  d.registerFontkit(fontkit);
  const font = await d.embedFont(fs.readFileSync('C:/Windows/Fonts/malgun.ttf'), { subset: true });
  const special = {
    1: ['Zebra appears here first.', 'The final result is in a table.', 'Ages 3–5 years.'],
    2: ['They improved their self-effi-', 'cacy during the course.', 'It needs problem', 'solving skills.'],
    3: ['인 공 지 능 교 육 과정', '컴퓨팅사', '고력을 기른다.', '각자 활동한다.'],
    7: ['A second ZEBRA is on this page.'],
    12: ['The last zebra is far away.'],
  };
  for (let i = 1; i <= 12; i++) {
    const p = d.addPage([595, 842]);
    (special[i] ?? ['Nothing special.']).forEach((t, k) => p.drawText(t, { x: 70, y: 500 - k * 18, size: 12, font }));
  }
  fs.writeFileSync(main, await d.save());
  const s = await PDFDocument.create();
  s.addPage([595, 842]).drawRectangle({ x: 60, y: 400, width: 300, height: 200, color: rgb(0.6, 0.6, 0.6) });
  fs.writeFileSync(scan, await s.save());
}

(async () => {
  await makePdfs();
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: path.join(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_FAKE_TRANSLATE: '1' },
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
  const until = async (fn, arg, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await win.waitForTimeout(100)) if (await win.evaluate(fn, arg)) return true;
    return false;
  };
  const send = (ch, arg) => app.evaluate(({ BrowserWindow }, [c, x]) => BrowserWindow.getAllWindows()[0].webContents.send(c, x), [ch, arg]);
  const open = async (p) => {
    await send('documents:open-path-event', p);
    await until((name) => document.getElementById('doc-title').textContent === name, path.basename(p));
    await win.waitForTimeout(1500);
    if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');
  };
  const count = () => win.textContent('#find-bar .find-count');
  /** 찾을 말을 쓰고 결과가 나올 때까지 */
  const find = async (q) => {
    await win.fill('#find-bar input', q);
    await win.waitForTimeout(350);
    await until(() => !/읽는 중/.test(document.querySelector('#find-bar .find-count').textContent));
    return count();
  };
  const press = async (k) => {
    await win.press('#find-bar input', k);
    await win.waitForTimeout(150);
    return count();
  };
  const top = (id = 'viewer') => win.evaluate((x) => Math.round(document.getElementById(x).scrollTop), id);
  const pageNo = () => win.inputValue('#page-input');
  /** 지금 결과 표시와 실제 글자의 가장자리 차이(px) */
  const offBy = (word) =>
    win.evaluate((w) => {
      const mark = document.querySelector('#viewer .find-hit.current');
      const walker = document.createTreeWalker(mark.closest('.page').querySelector('.textLayer'), NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.data.toLowerCase().indexOf(w);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + w.length);
        const [a, b] = [r.getBoundingClientRect(), mark.getBoundingClientRect()];
        return Math.max(Math.abs(a.left - b.left), Math.abs(a.right - b.right), Math.abs(a.top - b.top), Math.abs(a.bottom - b.bottom));
      }
      return 999;
    }, word);

  // ---- 열기, 모든 쪽 세기, 다음·이전 ----
  await open(main);
  const startTop = await top();
  await win.keyboard.press('Control+f');
  check('Ctrl+F로 찾기 막대가 열리고 입력 칸에 커서', (await win.isVisible('#find-bar')) && (await win.evaluate(() => document.activeElement.name === 'find')));
  const far = await win.evaluate(() => !document.querySelector('#viewer .page[data-page="12"] .textLayer').childNodes.length);
  check('입력하는 대로 찾음: 아직 안 그린 쪽까지 셈, 대소문자 무시', far && (await find('zebra')) === '1/3', `12쪽 안 그림=${far}, ${await count()}`);
  check('Enter: 다음 (7쪽)', (await press('Enter')) === '2/3' && (await until(() => document.getElementById('page-input').value === '7')));
  check('Enter: 안 그린 12쪽으로 이동', (await press('Enter')) === '3/3' && (await until(() => document.getElementById('page-input').value === '12')));
  await until(() => document.querySelector('#viewer .page[data-page="12"] .textLayer').childNodes.length > 0);
  await win.waitForTimeout(400);
  const d1 = await offBy('zebra');
  await win.click('[data-cmd=zoom-in]');
  await win.click('[data-cmd=zoom-in]');
  await win.waitForTimeout(900);
  const d2 = await offBy('zebra');
  check('표시가 글자 위에 정확히, 확대해도 그대로', d1 < 2 && d2 < 2, `차이 ${d1.toFixed(2)}px → 확대 후 ${d2.toFixed(2)}px`);
  await win.click('[data-cmd=zoom-fit]');
  await win.waitForTimeout(500);
  check('끝에서 Enter는 처음으로, Shift+Enter는 이전으로', (await press('Enter')) === '1/3' && (await press('Shift+Enter')) === '3/3');
  await win.click('[data-find=prev]');
  check('▲▼ 버튼', (await count()) === '2/3' && (await (await win.click('[data-find=next]'), count())) === '3/3');

  // ---- 뒤로 가기: 여러 번 넘겨도 찾기를 시작한 자리 한 번만 ----
  await win.click('[data-nav=back]');
  await win.waitForTimeout(600);
  check('뒤로 한 번이면 찾기를 시작한 자리', (await pageNo()) === '1' && Math.abs((await top()) - startTop) < 100, `${await pageNo()}쪽, ${startTop} → ${await top()}`);
  await win.click('[data-nav=back]');
  check('그다음 뒤로는 문서를 열기 전(라이브러리): 결과마다 쌓이지 않음', await until(() => document.body.dataset.view === 'home'));
  await win.click('[data-nav=forward]');
  await until(() => document.body.dataset.view === 'reader');
  await win.waitForTimeout(1200);

  // ---- 도구줄 버튼, 끊긴 낱말·줄바꿈·한글 빈칸, 엉뚱한 낱말 ----
  await win.click('.toolbar [data-cmd=find]');
  check('도구줄 [찾기] 버튼', await win.isVisible('#find-bar'));
  for (const [q, want, why] of [
    ['self-efficacy', '1/1', '줄 끝 하이픈으로 끊긴 낱말'],
    ['efficacy', '1/1', '줄 끝 하이픈으로 끊긴 낱말의 일부'],
    ['problem solving', '1/1', '줄바꿈에 걸친 구절'],
    ['인공지능교육', '1/1', '글자 사이에 빈칸이 낀 한글'],
    ['컴퓨팅 사고력', '1/1', '줄바꿈에 걸친 한글(띄어쓰기도 다름)'],
    ['in a', '1/1', '"final" 속의 ina는 빼고 "in a"만'],
    ['3-5', '1/1', '다른 모양의 줄표'],
  ]) check(`찾기 "${q}": ${why}`, (await find(q)) === want, await count());
  check('"35"는 "3–5"에서 잡히지 않음 / 없으면 안내', (await find('35')) === '찾는 글자가 없어요', await count());
  check('"가"는 "각"에서 잡히지 않음', (await find('가')) === '찾는 글자가 없어요', await count());

  // ---- 한글 조합 중 ----
  await find('zebra');
  await win.evaluate(() => document.querySelector('#find-bar input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true })));
  await win.waitForTimeout(150);
  check('조합 중 Enter는 다음으로 넘기지 않음', (await count()) === '1/3', await count());
  await win.fill('#find-bar input', '');
  const cdp = await win.context().newCDPSession(win);
  await cdp.send('Input.imeSetComposition', { text: '각자', selectionStart: 2, selectionEnd: 2 });
  await win.waitForTimeout(500);
  const composing = await count();
  await cdp.send('Input.insertText', { text: '각자' });
  await win.waitForTimeout(500);
  check('조합 중에도 입력하는 대로 찾고, 확정 뒤에도 같은 결과', composing === '1/1' && (await count()) === '1/1' && (await win.inputValue('#find-bar input')) === '각자', `${composing} → ${await count()}`);
  await win.press('#find-bar input', 'Escape');
  check('Esc로 닫으면 표시도 사라짐', (await win.isHidden('#find-bar')) && (await win.locator('.find-hit').count()) === 0);

  // ---- 스캔본 ----
  await open(scan);
  await win.keyboard.press('Control+f');
  await win.waitForTimeout(500);
  check('글자 없는 문서는 이유를 보임', /글자가 없는 PDF/.test(await count()), await count());

  // ---- 나란히 보기 (가짜 번역) ----
  await open(dense);
  check('다른 문서를 열면 찾기 막대가 닫힘', await win.isHidden('#find-bar'));
  await win.click('#btn-translate');
  await win.check('#translate-dialog [name=reviewFirst]'); // 용어집을 확인하는 흐름
  await win.click('#translate-dialog [data-act=prepare]');
  await until(() => !!document.querySelector('#translate-dialog [name=glossary]'), null, 60000);
  await win.click('#translate-dialog [data-act=start]');
  await until(() => /✓/.test(document.getElementById('btn-translate').textContent), null, 120000);
  await win.evaluate(() => document.getElementById('translate-dialog').close());
  await until(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page').length === 3);
  await win.waitForTimeout(1500);
  await win.click('#viewer', { position: { x: 5, y: 200 } });
  await win.keyboard.press('Control+f');
  const orig = await find('Learners solve');
  check('나란히 보기: 원문 창에서 찾고 어느 창인지 보임', /^1\/\d{2,}$/.test(orig) && (await win.textContent('.find-pane')) === '원문에서', orig);
  await win.click('#viewer-ko', { position: { x: 5, y: 200 } });
  await until(() => document.querySelector('.find-pane').textContent === '한국어에서' && !/읽는 중/.test(document.querySelector('.find-count').textContent));
  await win.waitForTimeout(400);
  check('한국어 창을 누르면 그 창에서 다시 찾고, 번역문에 덮인 원문은 안 잡힘', (await count()) === '찾는 글자가 없어요', await count());
  const inKo = await find('가나다라');
  await win.waitForTimeout(400);
  const marks = await win.evaluate(() => [document.querySelectorAll('#viewer .find-hit').length, document.querySelectorAll('#viewer-ko .find-hit').length]);
  check('번역문을 찾아 한국어 창에만 표시', /^\d+\/\d+$/.test(inKo) && marks[0] === 0 && marks[1] > 0, `${inKo}, 표시 ${marks}`);
  const before = [await top(), await top('viewer-ko')];
  await press('Shift+Enter');
  await win.waitForTimeout(500);
  const moved = [await top(), await top('viewer-ko')];
  await win.click('[data-nav=back]');
  await win.waitForTimeout(800);
  const after = [await top(), await top('viewer-ko')];
  check('뒤로: 원문·한국어 두 창이 함께 돌아옴', moved[1] - before[1] > 300 && after.every((t, i) => Math.abs(t - before[i]) < 100), JSON.stringify({ before, moved, after }));
  await win.click('[data-split=ko]');
  await win.waitForTimeout(500);
  check('한국어만 보기에서도 찾기', /^\d+\/\d+$/.test(await find('가나다라')) && (await win.textContent('.find-pane')) === '한국어에서', await count());
  await send('menu:command', 'home');
  check('라이브러리로 가면 찾기 막대가 닫힘', (await until(() => document.body.dataset.view === 'home')) && !(await win.evaluate(() => !document.getElementById('find-bar').hidden)));

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
