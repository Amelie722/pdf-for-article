// 고르기만 했을 때의 번역: 선택 메뉴 바로 아래에 번역이 보이는지, 사용량을 아끼는 규칙(저장된 번역 먼저·한 문단까지만 자동·
// 고른 범위를 고치는 동안은 부르지 않음·한 번에 하나·마지막 것만), 고른 뒤 칠해도 다시 부르지 않음(고른 글과 칠한 글이 같음),
// 짧은 글·긴 글·한글 문서·한글 논문 안의 영어 초록(문서가 아니라 고른 글로 정함)·설정 끄기·닫기·사용량 표시.
// Claude는 가짜이고, 보낸 글과 횟수를 globalThis.testPrompts로 확인한다. 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/drag-translate-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { _electron: electron } = require('playwright-core');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
fs.mkdirSync(docs, { recursive: true });
const file = (n) => path.join(docs, `${n}.pdf`);

async function makePdf(name, lines, text, gap = 40) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.TimesRoman);
  const p = d.addPage([595, 842]);
  for (let k = 1; k <= lines; k++) p.drawText(text(k), { x: 50, y: 800 - k * gap, size: gap < 20 ? 9 : 11, font });
  fs.writeFileSync(file(name), await d.save());
}

(async () => {
  await makePdf('en', 16, (k) => `Sentence ${k} explains how learners build mental models.`);
  await makePdf('fail', 6, (k) => `FAKEPAGEFAIL line ${k} describes the limits of this classroom study.`);
  await makePdf('long', 58, (k) => `Long line ${k} gives a detailed account of methods, participants, measures and procedures.`, 13);
  fs.copyFileSync(path.join(fixtures, '다운로드_123.pdf'), file('kor'));
  // 한글 논문 + 영어 초록 (문서 언어는 한국어로 판별된다)
  {
    const d = await PDFDocument.create();
    d.registerFontkit(fontkit);
    const font = await d.embedFont(fs.readFileSync('C:/Windows/Fonts/malgun.ttf'), { subset: true });
    const p = d.addPage([595, 842]);
    const lines = [
      ...Array.from({ length: 6 }, (_, k) => `생성형 인공지능을 활용한 수업에서 학습자의 자기조절 능력 변화를 살펴본 연구 ${k + 1}입니다.`),
      'Abstract',
      'This study examines how generative AI changes self-regulated learning in classrooms.',
      'Participants were thirty undergraduate students in a teacher education program.',
      ...Array.from({ length: 12 }, (_, k) => `본문 ${k + 1}: 연구 결과 학습자는 계획 세우기와 점검 단계에서 뚜렷한 차이를 보였습니다.`),
    ];
    lines.forEach((t, i) => p.drawText(t, { x: 50, y: 800 - (i + 1) * 34, size: 11, font }));
    fs.writeFileSync(file('mixed'), await d.save());
  }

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
  /** 고른 글 번역으로 보낸 글 (<sentences> 안의 글만) */
  const sentTexts = () => app.evaluate(() => (globalThis.testPrompts ?? []).filter((p) => p.includes('<context_before>')).map((p) => p.match(/<sentences>([\s\S]*?)<\/sentences>/)[1]));
  const calls = async () => (await sentTexts()).length;
  const ids = await win.evaluate(async (list) => {
    const out = {};
    for (const [k, p] of list) {
      const { doc } = await window.api.openPath(p);
      await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title: `${k} paper`, authors: [], year: 2024, journal: 'Journal of Tests' });
      out[k] = doc.id;
    }
    return out;
  }, ['en', 'fail', 'long', 'kor', 'mixed'].map((n) => [n, file(n)]));
  const go = async (n) => {
    await send('documents:open-path-event', file(n));
    if (!(await until((x) => document.getElementById('doc-title').textContent === x, `${n}.pdf`))) throw new Error(`열리지 않음: ${n}`);
    await until(() => document.querySelectorAll('#viewer .page[data-page="1"] .textLayer span').length > 3);
    await win.waitForTimeout(400);
  };
  const anns = (n) => win.evaluate((id) => window.api.listAnnotations(id), ids[n]);
  // 번역할지는 문서가 아니라 고른 글로 정하므로 문서를 열고 기다릴 것이 없다
  const ready = async () => true;
  /** 그 글이 든 줄의 차례 (select에 넘김) */
  const lineOf = (re) => win.evaluate((r) => [...document.querySelectorAll('#viewer .page[data-page="1"] .textLayer span')].filter((s) => s.textContent.trim().length > 3 && s.firstChild?.nodeType === 3).findIndex((s) => new RegExp(r).test(s.textContent)), re.source);
  /** from~to번째 줄을 고르고 마우스를 뗀 것처럼 알린다. scroll: 먼저 보이게 옮김 (빠르게 다시 고르는 시험에서는 끈다) */
  const select = async (from, to = from, { chars = 0, scroll = true } = {}) => {
    if (scroll) {
      await win.evaluate(
        (from) => [...document.querySelectorAll('#viewer .page[data-page="1"] .textLayer span')].filter((s) => s.textContent.trim().length > 3 && s.firstChild?.nodeType === 3)[from].scrollIntoView({ block: 'center' }),
        from,
      );
      await win.waitForTimeout(300);
    }
    const text = await win.evaluate(
      ({ from, to, chars }) => {
        const spans = [...document.querySelectorAll('#viewer .page[data-page="1"] .textLayer span')].filter((s) => s.textContent.trim().length > 3 && s.firstChild?.nodeType === 3);
        const a = spans[from];
        const b = spans[Math.min(to, spans.length - 1)];
        const r = document.createRange();
        r.setStart(a.firstChild, 0);
        r.setEnd(b.firstChild, chars || b.textContent.length);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        document.getElementById('viewer').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return r.toString();
      },
      { from, to, chars },
    );
    await win.waitForSelector('#selection-toolbar:not([hidden])');
    return text;
  };
  const box = () => win.evaluate(() => { const b = document.querySelector('.sel-ko'); return b && !b.hidden ? b.textContent : ''; });
  const boxIs = (re, ms) => until((r) => { const b = document.querySelector('.sel-ko'); return !!b && !b.hidden && new RegExp(r).test(b.textContent); }, re.source, ms);
  const boxGone = (ms = 3000) => until(() => document.querySelector('.sel-ko')?.hidden !== false, null, ms);
  const paint = () => win.click('#selection-toolbar .swatch-lbl[data-color="#81c784"]');

  // ---- 1. 고르면 메뉴 바로 아래에 번역 ----
  check('설정은 기본으로 켜져 있음', (await win.evaluate(() => window.api.getSettings())).dragTranslate === true);
  await go('en');
  await ready();
  await select(4);
  const waiting = await boxIs(/번역 중…/, 1500);
  check('고르면 메뉴 아래에 "번역 중…" → 번역이 보임', waiting && (await boxIs(/\[번역\]/)), await box());
  const place = await win.evaluate(() => {
    const t = document.getElementById('selection-toolbar').getBoundingClientRect();
    const b = document.querySelector('.sel-ko').getBoundingClientRect();
    const s = getSelection().getRangeAt(0).getBoundingClientRect();
    return { below: Math.round(b.top - t.bottom), left: Math.round(b.left - t.left), width: Math.round(b.width - t.width), inside: b.bottom <= innerHeight && b.top >= 0, overSel: b.top < s.bottom && b.bottom > s.top };
  });
  check('번역 칸은 메뉴 바로 아래·같은 폭이고 창 안에, 고른 글을 가리지 않음', place.below >= 0 && place.below <= 8 && place.left === 0 && place.width === 0 && place.inside && !place.overSel, JSON.stringify(place));
  await win.screenshot({ path: path.join(work, 'drag.png') });
  const [first] = await sentTexts();
  check('고른 글만 Claude에 보냄 (한 번)', (await calls()) === 1 && first.includes('Sentence 5 explains') && !first.includes('Sentence 4 explains'), first);

  // ---- 2. 고른 뒤 칠하면 다시 부르지 않음 (고른 글 = 칠한 글) ----
  await paint();
  const gone = await boxGone();
  await until(async (id) => (await window.api.listAnnotations(id)).some((a) => a.ko), ids.en, 3000);
  const [hl] = await anns('en');
  check('칠하면 번역 칸은 닫히고, 하이라이트에 같은 번역이 바로 붙음 (Claude 다시 안 부름)', gone && hl?.ko.startsWith('[번역]') && (await calls()) === 1, `${hl?.ko.slice(0, 20)} / ${await calls()}`);
  await win.keyboard.press('Escape');

  // ---- 3. 같은 글을 다시 고르면 저장된 번역 ----
  await select(4);
  check('같은 글을 다시 고르면 저장된 번역이 바로 (부르지 않음)', (await boxIs(/\[번역\]/, 1000)) && (await calls()) === 1);

  // ---- 4. 고른 범위를 빠르게 고치면 마지막 것만 ----
  await select(6);
  await select(7, 7, { scroll: false });
  await select(8, 8, { scroll: false });
  await boxIs(/\[번역\]/);
  let sent = (await sentTexts()).slice(1);
  check('빠르게 다시 고르면 마지막 글만 부름', sent.length === 1 && sent[0].includes('Sentence 9 explains'), JSON.stringify(sent));

  // ---- 5. 답을 기다리는 동안 다시 고르면: 하나씩, 지나간 선택은 건너뜀 ----
  await select(1);
  for (const end = Date.now() + 3000; Date.now() < end && (await calls()) < 3; ) await win.waitForTimeout(50);
  await select(2, 2, { scroll: false }); // 이것은 기다리다가 다음 것에 밀림
  await win.waitForTimeout(500);
  await select(10, 10, { scroll: false });
  const running = (await calls()) === 3;
  await boxIs(/\[번역\]/);
  await win.waitForTimeout(1800);
  sent = (await sentTexts()).slice(2);
  check('기다리는 중에 다시 고르면 한 번에 하나씩, 중간 것은 부르지 않음',
    running && sent.length === 2 && sent[0].includes('Sentence 2 explains') && sent[1].includes('Sentence 11 explains'), JSON.stringify(sent));
  check('그때 칸에는 마지막에 고른 글의 번역', (await box()).startsWith('[번역]'));

  // ---- 6. 짧은 글, 닫기 ----
  let n = await calls();
  await select(12, 12, { chars: 2 });
  await win.waitForTimeout(1200);
  check('두 글자는 번역 칸을 띄우지 않고 부르지 않음', !(await box()) && (await calls()) === n);
  await select(12);
  await boxIs(/번역/);
  await win.keyboard.press('Escape');
  check('Esc로 메뉴를 닫으면 번역 칸도 닫힘', await boxGone());
  await win.waitForTimeout(1600);

  // ---- 7. 긴 글 ----
  await go('long');
  await ready();
  n = await calls();
  await select(0, 30);
  const asks = await boxIs(/글이 길어서.*번역하기/);
  await win.waitForTimeout(800);
  const asked = await calls();
  await win.click('.sel-ko [data-act=go]');
  check('한 문단이 넘는 글은 부르지 않고 [번역하기]를 눌러야 번역', asks && asked === n && (await boxIs(/\[번역\]/)) && (await calls()) === n + 1, `${asked - n} → ${(await calls()) - n}`);
  await win.keyboard.press('Escape');

  // ---- 8. 실패 ----
  await go('fail');
  await ready();
  await select(1);
  check('실패하면 칸에 이유와 [다시]', await boxIs(/번역하지 못했어요: 시험용 번역 실패.*다시/), await box());
  await app.evaluate(() => void (globalThis.testNoFail = true));
  await win.click('.sel-ko [data-act=go]');
  check('[다시]를 누르면 번역됨', await boxIs(/\[번역\]/));
  await win.keyboard.press('Escape');

  // ---- 9. 한글 문서 ----
  await go('kor');
  await win.waitForTimeout(2500);
  n = await calls();
  await select(6);
  await win.waitForTimeout(1200);
  check('한글 논문의 한글 글은 번역 칸이 없고 부르지 않음 ([번역]도 없음)', !(await box()) && (await calls()) === n && !(await win.isVisible('#selection-toolbar .ko-btn')));
  await win.keyboard.press('Escape');

  // ---- 9-1. 한글 논문 안의 영어 초록 ----
  await go('mixed');
  const lang = await win.evaluate((id) => window.api.documentLanguage(id), ids.mixed);
  n = await calls();
  const ab = await lineOf(/^This study examines/);
  await select(ab, ab + 1);
  const shownKo = await boxIs(/\[번역\]/);
  const abSent = (await sentTexts()).slice(n);
  check('한글 논문(언어: 한국어)이라도 영어 초록을 고르면 번역이 보이고, 영어만 보냄',
    lang === 'ko' && shownKo && abSent.length === 1 && abSent[0].includes('This study examines') && abSent[0].includes('Participants were') && !/[가-힣]/.test(abSent[0]), `${lang} / ${JSON.stringify(abSent)}`);
  check('그 영어 초록에서는 선택 메뉴에 [번역]이 보임', await win.isVisible('#selection-toolbar .ko-btn'));
  await paint();
  await until(async (id) => (await window.api.listAnnotations(id)).some((a) => a.ko), ids.mixed, 3000);
  const mixedHl = (await anns('mixed')).find((a) => a.side !== 'ko');
  check('칠하면 같은 번역이 하이라이트에 붙음 (다시 부르지 않음)', !!mixedHl?.ko.startsWith('[번역]') && (await calls()) === n + 1, `${mixedHl?.ko.slice(0, 20)} / ${(await calls()) - n}`);
  await win.keyboard.press('Escape');
  const koLine = await lineOf(/^본문 3:/);
  await select(koLine);
  await win.waitForTimeout(1200);
  check('같은 논문의 한글 본문은 번역 칸이 없고 부르지 않음', !(await box()) && (await calls()) === n + 1 && !(await win.isVisible('#selection-toolbar .ko-btn')));
  await win.keyboard.press('Escape');

  // ---- 10. 사용량·설정 끄기 ----
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'settings' })));
  await win.waitForSelector('#settings-dialog[open]');
  const usage = await until(() => /고른 글 번역/.test(document.querySelector('#settings-dialog .usage-box').textContent));
  check('사용량에 "고른 글 번역"이 따로 보이고, 설정이 켜져 있음', usage && (await win.isChecked('#settings-dialog [name=dragTranslate]')));
  await win.uncheck('#settings-dialog [name=dragTranslate]');
  await until(async () => !(await window.api.getSettings()).dragTranslate);
  await win.evaluate(() => document.getElementById('settings-dialog').close());
  await go('en');
  await ready();
  n = await calls();
  await select(13);
  await win.waitForTimeout(1500);
  check('끄면 골라도 번역 칸이 없고 부르지 않음 ([번역] 버튼은 있음)', !(await box()) && (await calls()) === n && (await win.isVisible('#selection-toolbar .ko-btn')));

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
