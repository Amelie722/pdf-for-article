// 하이라이트 번역: 칠하기는 바로·번역은 뒤에, 말풍선(번역 중·실패·다시·닫기·다시 보기), 메모와 다른 칸, 저장한 번역 다시 쓰기,
// 전체 번역의 문장 쓰기(Claude를 부르지 않음), 실행 취소·다시 실행, 답이 오기 전에 취소·삭제·논문 바꾸기,
// 짧은·긴 글, 한글 문서와 번역본 쪽, 설정 끄기, 목록·메모 모음·카드·사용량.
// Claude는 가짜이고, 보낸 글과 횟수를 globalThis.testPrompts로 확인한다. 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/highlight-ko-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { _electron: electron } = require('playwright-core');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
fs.mkdirSync(docs, { recursive: true });
const file = (n) => path.join(docs, `${n}.pdf`);

async function makePdf(name, pages, lines, text, gap = 40) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.TimesRoman);
  for (let i = 1; i <= pages; i++) {
    const p = d.addPage([595, 842]);
    for (let k = 1; k <= lines; k++) p.drawText(text(i, k), { x: 50, y: 800 - k * gap, size: gap < 20 ? 9 : 11, font });
  }
  fs.writeFileSync(file(name), await d.save());
}

(async () => {
  await makePdf('en', 2, 14, (i, k) => `Sentence ${k} of page ${i} explains how learners build mental models.`);
  await makePdf('other', 1, 10, (i, k) => `Another paper line ${k} reports results about classroom teaching.`);
  await makePdf('fail', 1, 6, (i, k) => `FAKEPAGEFAIL line ${k} describes the limits of this classroom study.`);
  await makePdf('long', 1, 58, (i, k) => `Long line ${k} gives a detailed account of methods, participants, measures and procedures.`, 13);
  await makePdf('full', 2, 8, (i, k) => `Full sentence ${k} on page ${i} describes the learning outcomes.`, 70);
  fs.copyFileSync(path.join(fixtures, '다운로드_123.pdf'), file('kor'));

  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: path.join(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_FAKE_TRANSLATE: '1' },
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
  const until = async (fn, arg, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await win.waitForTimeout(60)) if (await win.evaluate(fn, arg)) return true;
    return false;
  };
  const send = (ch, arg) => app.evaluate(({ BrowserWindow }, [c, x]) => BrowserWindow.getAllWindows()[0].webContents.send(c, x), [ch, arg]);
  /** 하이라이트 번역으로 보낸 글 (전체 번역·용어집은 빼고) */
  const prompts = () => app.evaluate(() => (globalThis.testPrompts ?? []).filter((p) => p.includes('<context_before>')));
  const calls = async () => (await prompts()).length;
  const ids = await win.evaluate(async (list) => {
    const out = {};
    for (const [k, p] of list) {
      const { doc } = await window.api.openPath(p);
      await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title: `${k} paper`, authors: [], year: 2024, journal: 'Journal of Tests' });
      out[k] = doc.id;
    }
    return out;
  }, ['en', 'other', 'fail', 'long', 'full', 'kor'].map((n) => [n, file(n)]));
  const go = async (n) => {
    await send('documents:open-path-event', file(n));
    if (!(await until((x) => document.getElementById('doc-title').textContent === x, `${n}.pdf`))) throw new Error(`열리지 않음: ${n}`);
    await until(() => document.querySelectorAll('#viewer .page[data-page="1"] .textLayer span').length > 3);
    await win.waitForTimeout(400);
  };
  const anns = (n) => win.evaluate((id) => window.api.listAnnotations(id), ids[n]);
  // 번역할지는 문서가 아니라 고른 글로 정하므로 문서를 열고 기다릴 것이 없다
  const ready = async () => true;
  /** from~to번째 줄을 고른다 (chars를 주면 첫 줄의 앞 몇 글자만) */
  const select = async (from, to = from, { viewer = 'viewer', chars = 0 } = {}) => {
    // 화면 밖의 글은 드래그할 수 없고 메뉴도 뜨지 않으므로, 보이는 곳으로 먼저 옮긴다
    await win.evaluate(
      ({ viewer, from }) =>
        [...document.querySelectorAll(`#${viewer} .page[data-page="1"] .textLayer span`)]
          .filter((s) => s.textContent.trim().length > 3 && (viewer !== 'viewer-ko' || /[가-힣]/.test(s.textContent)) && s.firstChild?.nodeType === 3)
          [from].scrollIntoView({ block: 'center' }),
      { viewer, from },
    );
    await win.waitForTimeout(300);
    const text = await win.evaluate(
      ({ viewer, from, to, chars }) => {
        const spans = [...document.querySelectorAll(`#${viewer} .page[data-page="1"] .textLayer span`)].filter((s) => s.textContent.trim().length > 3 && (viewer !== 'viewer-ko' || /[가-힣]/.test(s.textContent)) && s.firstChild?.nodeType === 3);
        const a = spans[from];
        const b = spans[Math.min(to, spans.length - 1)];
        const r = document.createRange();
        r.setStart(a.firstChild, 0);
        r.setEnd(b.firstChild, chars || b.textContent.length);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        document.getElementById(viewer).dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return r.toString();
      },
      { viewer, from, to, chars },
    );
    await win.waitForSelector('#selection-toolbar:not([hidden])');
    return text;
  };
  const paint = () => win.click('#selection-toolbar .swatch-lbl[data-color="#81c784"]');
  const bubble = () => win.evaluate(() => document.querySelector('.hl-ko-pop')?.textContent ?? '');
  const bubbleIs = (re, ms) => until((r) => new RegExp(r).test(document.querySelector('.hl-ko-pop')?.textContent ?? ''), re.source, ms);
  const key = (k) => win.evaluate((x) => document.dispatchEvent(new KeyboardEvent('keydown', { key: x, ctrlKey: true, bubbles: true })), k);
  const clickHl = (id) =>
    win.evaluate((x) => {
      const r = document.querySelector(`#viewer .hl[data-id="${x}"]`).getBoundingClientRect();
      const page = document.querySelector('#viewer .page[data-page="1"]');
      for (const t of ['mousedown', 'mouseup', 'click']) page.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    }, id);

  // 이 시험은 칠할 때의 번역만 잰다: 고르기만 했을 때의 번역(drag-translate-test.js)은 끈다
  await win.evaluate(() => window.api.setPreference('dragTranslate', '0').then((s) => window.dispatchEvent(new CustomEvent('app:settings-changed', { detail: s }))));

  // ---- 1. 하이라이트 → 번역 ----
  await go('en');
  check('영어 논문에서는 선택 메뉴에 [번역]이 있음', (await ready()) && (await select(4), await win.isVisible('#selection-toolbar .ko-btn')));
  await win.screenshot({ path: path.join(work, 'menu.png') });
  await win.waitForTimeout(1500);
  check('드래그만으로는 번역하지 않음', (await calls()) === 0 && !(await bubble()));
  const t0 = Date.now();
  await paint();
  const painted = await until(() => document.querySelectorAll('#viewer .hl').length > 0, null, 3000);
  const paintMs = Date.now() - t0;
  check('하이라이트는 번역을 기다리지 않고 칠해지고 "번역 중…"', painted && (await bubbleIs(/번역 중…/, 1500)) && (await anns('en'))[0].ko === '', `${paintMs}ms`);
  check('번역이 오면 말풍선에 보임', await bubbleIs(/\[번역\]/), await bubble());
  await win.screenshot({ path: path.join(work, 'bubble.png') });
  const [first] = await anns('en');
  check('번역은 메모가 아닌 다른 칸에 저장', first.ko.startsWith('[번역]') && first.note === '' && first.kind === 'highlight', first.ko.slice(0, 30));
  const sent = (await prompts())[0];
  const part = (tag) => sent.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))[1];
  check('고른 글만 번역하고, 앞뒤 글은 문맥으로 보냄',
    part('sentences').includes('Sentence 5 of') && !part('sentences').includes('Sentence 4 of') && part('context_before').includes('Sentence 4 of') && part('context_after').includes('Sentence 6 of') && !part('context_after').includes('Sentence 5 of'));
  check('오른쪽 목록에서 원문 아래에 번역', await until((t) => document.querySelector('#annotation-list .card .ko-quote')?.textContent === t, first.ko));

  // ---- 2. 닫기·다시 보기, 실행 취소 ----
  await win.click('.hl-ko-pop [data-act=close]');
  const closed = !(await bubble());
  await clickHl(first.id);
  check('×로 닫고, 하이라이트를 누르면 다시 보임 (다시 부르지 않음)', closed && (await bubbleIs(/\[번역\]/)) && (await calls()) === 1);
  await key('z');
  check('실행 취소하면 하이라이트·번역·말풍선이 함께 사라짐', (await until(() => !document.querySelector('.hl-ko-pop') && !document.querySelector('#viewer .hl'))) && (await anns('en')).length === 0);
  await key('y');
  await until(() => !!document.querySelector('#viewer .hl'));
  const again = await anns('en');
  check('다시 실행하면 번역도 돌아옴 (다시 부르지 않음)', again.length === 1 && again[0].ko === first.ko && (await calls()) === 1);

  await select(7);
  await paint();
  await bubbleIs(/번역 중…/);
  await key('z');
  await until(() => document.querySelectorAll('#annotation-list .card').length === 1);
  await key('y');
  const rejoined = await until(async (id) => (await window.api.listAnnotations(id)).filter((a) => a.ko).length === 2, ids.en);
  check('답이 오기 전에 취소하고 다시 실행해도 번역이 붙고, 요청은 한 번', rejoined && (await calls()) === 2, String(await calls()));

  // ---- 3. 같은 글, 삭제, 논문 바꾸기 ----
  await select(4);
  await paint();
  check('같은 글은 저장한 번역을 씀 (부르지 않음)', (await until(async (id) => (await window.api.listAnnotations(id)).filter((a) => a.ko).length === 3, ids.en)) && (await calls()) === 2, String(await calls()));

  await select(9);
  await paint();
  await bubbleIs(/번역 중…/);
  const doomed = (await anns('en')).find((a) => !a.ko);
  await win.evaluate((id) => document.querySelector(`#annotation-list .card[data-id="${id}"] [data-act=delete]`).click(), doomed.id);
  await until(() => !document.querySelector('.hl-ko-pop'));
  await win.waitForTimeout(2500);
  check('답이 오기 전에 지우면 다른 하이라이트에 붙지 않고 말풍선도 닫힘', (await anns('en')).length === 3 && !(await anns('en')).some((a) => a.text === doomed.text) && !(await bubble()));

  await select(11);
  await paint();
  await bubbleIs(/번역 중…/);
  const moving = (await anns('en')).find((a) => !a.ko);
  await go('other');
  const noBubble = !(await bubble());
  await until(async ([d, id]) => !!(await window.api.listAnnotations(d)).find((a) => a.id === id)?.ko, [ids.en, moving.id]);
  await win.waitForTimeout(400);
  check('답이 오기 전에 논문을 바꾸면 원래 하이라이트에만 붙고, 새 논문에는 아무것도 나오지 않음',
    noBubble && !(await bubble()) && (await anns('other')).length === 0 && !!(await anns('en')).find((a) => a.id === moving.id).ko);

  // ---- 4. [번역]만, 메모, 짧은 글·긴 글 ----
  await ready();
  let n = await calls();
  await select(2);
  await win.click('#selection-toolbar [data-action=ko]');
  check('[번역]을 누르면 하이라이트 없이 번역만 보임', (await bubbleIs(/\[번역\]/)) && (await calls()) === n + 1 && (await anns('other')).length === 0);
  await select(4);
  await win.click('#selection-toolbar [data-action=note]');
  await win.fill('#note-dialog textarea', '내가 쓴 메모');
  await win.click('#note-dialog button[value=save]');
  await until(async (id) => (await window.api.listAnnotations(id)).some((a) => a.ko), ids.other);
  const memo = (await anns('other'))[0];
  check('[칠하고 메모]도 번역하고, 내 메모는 그대로', memo.note === '내가 쓴 메모' && memo.ko.startsWith('[번역]'), `${memo.note} / ${memo.ko.slice(0, 20)}`);
  n = await calls();
  await select(6);
  await win.click('#selection-toolbar [data-action=note-only]');
  await win.fill('#note-dialog textarea', '메모만');
  await win.click('#note-dialog button[value=save]');
  await until(async (id) => (await window.api.listAnnotations(id)).length === 2, ids.other);
  await select(7, 7, { chars: 2 });
  await paint();
  await until(async (id) => (await window.api.listAnnotations(id)).length === 3, ids.other);
  await win.waitForTimeout(1500);
  check('칠하지 않는 [메모만]과 두 글자 선택은 번역하지 않음', (await calls()) === n && (await anns('other')).filter((a) => a.ko).length === 1, String((await calls()) - n));

  await go('long');
  await ready();
  n = await calls();
  await select(0, 57);
  await paint();
  const asks = await bubbleIs(/자동으로 번역하지 않았어요.*번역하기/);
  await win.waitForTimeout(800);
  const asked = await calls();
  await win.click('.hl-ko-pop [data-act=go]');
  check('한 쪽쯤 되는 긴 글은 바로 부르지 않고, [번역하기]를 눌러야 번역', asks && asked === n && (await bubbleIs(/\[번역\]/)) && (await calls()) === n + 1, `${asked - n} → ${(await calls()) - n}`);

  // ---- 5. 실패 ----
  await go('fail');
  await ready();
  await select(1);
  await paint();
  check('실패하면 이유와 [다시]가 보이고 하이라이트는 남음', (await bubbleIs(/번역하지 못했어요: 시험용 번역 실패.*다시/)) && (await anns('fail')).length === 1 && (await anns('fail'))[0].ko === '', await bubble());
  await win.screenshot({ path: path.join(work, 'fail.png') });
  await app.evaluate(() => void (globalThis.testNoFail = true));
  await win.click('.hl-ko-pop [data-act=go]');
  check('[다시]를 누르면 번역됨', (await bubbleIs(/\[번역\]/)) && (await anns('fail'))[0].ko.startsWith('[번역]'));

  // ---- 6. 설정 끄기 ----
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'settings' })));
  await win.waitForSelector('#settings-dialog[open]');
  const defaultOn = await win.isChecked('#settings-dialog [name=highlightTranslate]');
  const usage = await until(() => /하이라이트 번역/.test(document.querySelector('#settings-dialog .usage-box').textContent));
  check('설정은 기본으로 켜져 있고, 사용량에 "하이라이트 번역"이 따로 보임', defaultOn && usage);
  await win.uncheck('#settings-dialog [name=highlightTranslate]');
  await until(async () => !(await window.api.getSettings()).highlightTranslate);
  await win.evaluate(() => document.getElementById('settings-dialog').close());
  n = await calls();
  await select(3);
  await paint();
  await until(async (id) => (await window.api.listAnnotations(id)).length === 2, ids.fail);
  await win.waitForTimeout(1500);
  const offCalls = (await calls()) - n;
  await select(4);
  await win.click('#selection-toolbar [data-action=ko]');
  check('끄면 하이라이트해도 번역하지 않고, [번역]은 쓸 수 있음', offCalls === 0 && (await bubbleIs(/\[번역\]/)), String(offCalls));
  await win.evaluate(() => window.api.setPreference('highlightTranslate', '1').then((s) => window.dispatchEvent(new CustomEvent('app:settings-changed', { detail: s }))));

  // ---- 7. 한글 문서 ----
  await go('kor');
  await win.waitForTimeout(2500);
  n = await calls();
  await select(6);
  const koBtn = await win.isVisible('#selection-toolbar .ko-btn');
  await paint();
  await until(async (id) => (await window.api.listAnnotations(id)).length === 1, ids.kor);
  await win.waitForTimeout(1500);
  check('한글 논문의 한글 글에서는 [번역]이 없고 하이라이트해도 번역하지 않음', !koBtn && (await calls()) === n && !(await bubble()));

  // ---- 8. 전체 번역이 있는 논문 ----
  await go('full');
  await ready();
  await win.click('#btn-translate');
  await win.check('#translate-dialog[open] [name=reviewFirst]'); // 용어집을 확인하는 흐름
  await win.click('#translate-dialog[open] [data-act=prepare]');
  await win.click('#translate-dialog[open] [data-act=start]', { timeout: 40000 });
  await until(async (id) => (await window.api.translationInfo(id)).status === 'done', ids.full, 60000);
  await until(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page[data-page="1"] .textLayer span').length > 3);
  await win.waitForTimeout(1500);
  n = await app.evaluate(() => globalThis.testPrompts.length);
  await select(2);
  await paint();
  const instant = await until(async (id) => (await window.api.listAnnotations(id)).some((a) => a.side === 'orig' && a.ko), ids.full, 1000);
  const full = await anns('full');
  const pair = full.find((a) => a.side === 'ko');
  check('전체 번역이 있으면 저장된 문장을 바로 씀 (Claude를 부르지 않음)',
    instant && (await app.evaluate(() => globalThis.testPrompts.length)) === n && !!pair && full.find((a) => a.side === 'orig').ko.replace(/\s/g, '') === pair.text.replace(/\s/g, ''), `${full.find((a) => a.side === 'orig')?.ko.slice(0, 40)} / ${pair?.text.slice(0, 40)}`);
  const layout = await win.evaluate(() => {
    const page = document.querySelector('#viewer-ko .page[data-page="1"]');
    const at = (e) => {
      const [r, b] = [e.getBoundingClientRect(), page.getBoundingClientRect()];
      return [r.left - b.left, r.top - b.top, r.width - b.width, r.height - b.height].map((x) => Math.round(x)).join();
    };
    return { canvas: at(page.querySelector('canvas')), text: at(page.querySelector('.textLayer')), covered: page.querySelectorAll('.textLayer .covered-orig').length };
  });
  check('번역본 쪽의 그림·글자 위치가 쪽과 맞고, 밑에 깔린 영어 8줄은 고를 수 없음', layout.canvas === '0,0,0,0' && layout.text === '0,0,0,0' && layout.covered === 8, JSON.stringify(layout));
  check('목록에 같은 번역이 두 번 나오지 않음', await until(() => document.querySelectorAll('#annotation-list .card').length === 1 && document.querySelectorAll('#annotation-list .ko-quote').length === 1));
  await win.screenshot({ path: path.join(work, 'full.png') });
  await win.keyboard.press('Escape');
  const koPicked = await select(3, 3, { viewer: 'viewer-ko' });
  const koSide = await win.isVisible('#selection-toolbar .ko-btn');
  await paint();
  await until(() => document.querySelectorAll('#annotation-list .card').length === 2);
  await win.waitForTimeout(800);
  // 가짜 번역은 문장마다 글이 같으므로, 방금 만든 것인지·이어졌는지·어느 문장인지를 따로 확인한다
  const before = new Set(full.map((a) => a.id));
  const fresh = (await anns('full')).filter((a) => !before.has(a.id));
  const [fo, fk] = [fresh.find((a) => a.side === 'orig'), fresh.find((a) => a.side === 'ko')];
  check('번역본 쪽에서 칠하면 원문의 같은 문장(4번째)과 이어지고 고른 번역이 붙음',
    fresh.length === 2 && !!fo?.linkId && fo.linkId === fk?.linkId && /^Full sentence 4 on page 1 .*outcomes\.$/.test(fo.text) && fo.ko.replace(/\s/g, '') === koPicked.replace(/\s/g, ''),
    JSON.stringify(fresh.map((a) => [a.side, a.text.slice(0, 22), !!a.linkId])));
  check('번역본 쪽에서는 [번역]이 없고, 하이라이트해도 부르지 않음', !koSide && (await app.evaluate(() => globalThis.testPrompts.length)) === n && !(await bubble()));

  // ---- 9. 메모 모음·카드 ----
  await go('other');
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'collection-current' })));
  await win.waitForSelector('#collection:not([hidden])');
  const shown = await until((t) => [...document.querySelectorAll('#collection .ko-quote')].some((x) => x.textContent === t), memo.ko);
  await win.fill('#collection [name=q]', memo.ko.slice(5, 14));
  check('메모 모음에 번역이 보이고 번역으로도 찾음', shown && (await win.locator('#collection .card').count()) === 1);
  await win.screenshot({ path: path.join(work, 'collection.png') });
  await win.click('#collection [data-act=close]');
  await send('menu:command', 'home');
  await until(() => document.body.dataset.view === 'home');
  await win.click('[data-view-mode=cards]');
  check('카드의 메모 미리보기에 번역', await until(([id, t]) => [...document.querySelectorAll(`#lib-cards [data-id="${id}"] .pv-ko`)].some((x) => x.textContent === t), [ids.other, memo.ko]));
  await win.screenshot({ path: path.join(work, 'cards.png') });

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
