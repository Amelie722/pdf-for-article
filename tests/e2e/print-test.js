// 인쇄: 원문·번역본·둘 다, 쪽 범위, 하이라이트·메모, 해상도, 여백에 안 잘림, 방향이 다른 쪽, 번역문에 덮인 원문이 안 비침,
// 없는·잠긴 파일 안내, 취소와 임시 파일 정리.
// 프린터도 Windows 인쇄 창도 쓰지 않는다: PAPER_READER_FAKE_PRINT 폴더에 같은 배치를 PDF로 뽑고, 그 파일과 인쇄용 그림을 검사한다.
// (시험용 데이터 폴더로 켠 앱은 이 값이 없어도 실제 인쇄를 하지 않는다)
// 실행: node tests/e2e/print-test.js <프로젝트> <작업 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { _electron: electron } = require('playwright-core');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const [project, work] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
const out = path.join(work, 'fake-print');
const data = path.join(work, 'data');
fs.mkdirSync(docs, { recursive: true });
const mixed = path.join(docs, 'mixed.pdf');
const long = path.join(docs, 'long.pdf');
const gone = path.join(docs, 'gone.pdf');

/** 1~3쪽 A4 세로, 4쪽 A4 가로, 5쪽 A5. 네 모서리에 검은 네모(잘림 확인), 원문 글자는 빨간색(비침 확인) */
async function makePdfs() {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.TimesRoman);
  for (const [w, h] of [[595, 842], [595, 842], [595, 842], [842, 595], [420, 595]]) {
    const p = d.addPage([w, h]);
    for (const x of [2, w - 12]) for (const y of [2, h - 12]) p.drawRectangle({ x, y, width: 10, height: 10, color: rgb(0, 0, 0) });
    for (let k = 0; k < 8; k++) p.drawText('Learners solve many problems with AI tools in the class.', { x: 60, y: h - 120 - k * 14, size: 11, font, color: rgb(1, 0, 0) });
  }
  fs.writeFileSync(mixed, await d.save());
  for (const [file, n] of [[long, 70], [gone, 1]]) {
    const l = await PDFDocument.create();
    const f = await l.embedFont(StandardFonts.TimesRoman);
    for (let i = 1; i <= n; i++) {
      const p = l.addPage([595, 842]);
      for (let k = 0; k < 45; k++) p.drawText(`${path.basename(file)} page ${i} line ${k + 1}: learners solve problems with AI tools in class.`, { x: 50, y: 790 - k * 16, size: 11, font: f });
    }
    fs.writeFileSync(file, await l.save());
  }
}

/** 다른 프로그램처럼 파일을 잠근다 */
const lock = (file) =>
  new Promise((resolve) => {
    const ps = spawn('powershell', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${file.replace(/'/g, "''")}','Open','Read','None'); Write-Output locked; Start-Sleep -Seconds 60; $f.Close()`], { windowsHide: true });
    ps.stdout.on('data', (x) => /locked/.test(String(x)) && resolve(ps));
  });

(async () => {
  await makePdfs();
  const pdfjs = await import(pathToFileURL(path.join(project, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs')).href);
  /** 뽑은 PDF: 쪽 크기와 쪽마다 들어 있는 글자 */
  const readPdf = async (file) => {
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0 }).promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const p = await pdf.getPage(i);
      const v = p.getViewport({ scale: 1 });
      pages.push({ w: Math.round(v.width), h: Math.round(v.height), text: (await p.getTextContent()).items.map((x) => x.str).join('') });
    }
    await pdf.destroy();
    return pages;
  };

  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: data, PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_PRINT: out, PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_FAKE_TRANSLATE: '1' },
  });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => check('화면 오류 없음', false, e.message));
  const vis = await app.evaluate(({ BrowserWindow, screen, app: a }) => {
    // 인쇄용 숨은 창도 한 번도 보이지 않는지 지켜본다
    globalThis.shownWindows = 0;
    a.on('browser-window-created', (_e, w) => w.on('show', () => globalThis.shownWindows++));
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
  const until = async (fn, arg, ms = 20000) => {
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
  const D = '#print-dialog';
  const status = () => win.textContent(`${D} .print-status`);
  const openPrint = async () => {
    await win.keyboard.press('Control+p');
    await win.waitForSelector(`${D}[open]`);
  };
  const go = () => win.click(`${D} .primary`);
  /** 인쇄하고 결과 읽기 */
  const print = async ({ side = 'orig', range = '', notes = false } = {}) => {
    fs.rmSync(out, { recursive: true, force: true });
    if (!(await win.isVisible(`${D}[open]`))) await openPrint();
    await win.check(`${D} [name=side][value=${side}]`);
    if (range) await win.fill(`${D} [name=range]`, range);
    else await win.check(`${D} [name=pages][value=all]`);
    await win.setChecked(`${D} [name=notes]`, notes);
    await go();
    const ok = await until(() => !document.getElementById('print-dialog').open, null, 120000);
    if (!ok) throw new Error(`인쇄가 끝나지 않음: ${await status()}`);
    return { job: JSON.parse(fs.readFileSync(path.join(out, 'job.json'), 'utf8')), a4: await readPdf(path.join(out, 'A4.pdf')), letter: await readPdf(path.join(out, 'Letter.pdf')) };
  };
  /** 인쇄용 그림의 크기와 색 점 수 */
  const image = (n) =>
    win.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext('2d');
      g.drawImage(bmp, 0, 0);
      const px = g.getImageData(0, 0, c.width, c.height).data;
      // red: 빨간 원문, yellow: 하이라이트, tinted: 회색이 아닌 모든 점 (검은 글자 둘레의 색 테두리까지)
      const r = { w: c.width, h: c.height, red: 0, yellow: 0, dark: 0, tinted: 0, redAt: null };
      for (let i = 0; i < px.length; i += 4) {
        const [R, G, B] = [px[i], px[i + 1], px[i + 2]];
        if (Math.max(R, G, B) - Math.min(R, G, B) > 3) r.tinted++;
        if (R > G + 12 && R > B + 12 && Math.abs(G - B) < 12) {
          r.red++;
          r.redAt ??= [(i / 4) % c.width, Math.floor(i / 4 / c.width), R, G, B];
        }
        else if (R > B + 40 && G > B + 30) r.yellow++;
        else if (R < 90 && G < 90 && B < 90) r.dark++;
      }
      return r;
    }, fs.readFileSync(path.join(out, `${n}.png`)).toString('base64'));
  /** 뽑은 PDF 첫 쪽에서 검은 네모들이 차지한 범위 (pt). 앱으로 열어 그려진 그림을 본다 */
  let copies = 0;
  const inkBox = async (name, size) => {
    const file = path.join(docs, `out-${++copies}-${name}`);
    fs.copyFileSync(path.join(out, name), file);
    await open(file);
    await until(() => document.querySelector('#viewer .page canvas')?.width > 400);
    await win.waitForTimeout(500);
    return win.evaluate(({ w, h }) => {
      const c = document.querySelector('#viewer .page canvas');
      const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let [x0, y0, x1, y1] = [c.width, c.height, 0, 0];
      for (let y = 0; y < c.height; y++)
        for (let x = 0; x < c.width; x++) {
          const i = (y * c.width + x) * 4;
          if (px[i] > 90 || px[i + 1] > 90 || px[i + 2] > 90) continue;
          [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
        }
      return { x0: (x0 / c.width) * w, y0: (y0 / c.height) * h, x1: (x1 / c.width) * w, y1: (y1 / c.height) * h };
    }, size);
  };
  const fmt = (b) => Object.values(b).map((v) => v.toFixed(1)).join(', ');
  const near = (a, b, t = 2.5) => Math.abs(a - b) <= t;
  /** 찍을 수 없는 가장자리(17pt) 안쪽에, 바라는 크기로, 가운데에 놓였는지 */
  const fits = (b, size, w, h) =>
    b.x0 > 16.5 && b.y0 > 16.5 && b.x1 < size.w - 16.5 && b.y1 < size.h - 16.5 && near(b.x1 - b.x0, w) && near(b.y1 - b.y0, h) && near(b.x0 + b.x1, size.w, 4) && near(b.y0 + b.y1, size.h, 4);
  const leftovers = () => (fs.existsSync(path.join(data, 'print-tmp')) ? fs.readdirSync(path.join(data, 'print-tmp')) : []);

  // ---- 인쇄 창 ----
  await open(mixed);
  await openPrint();
  check('Ctrl+P: 번역본이 없으면 "번역본 없음"으로 흐리게, 기본은 원문·전체·메모 없이',
    (await win.isDisabled(`${D} [name=side][value=ko]`)) && (await win.isDisabled(`${D} [name=side][value=both]`)) && /번역본 없음/.test(await win.textContent(`${D} .print-ko-note`)) &&
      (await win.isChecked(`${D} [name=side][value=orig]`)) && (await win.isChecked(`${D} [name=pages][value=all]`)) && !(await win.isChecked(`${D} [name=notes]`)));
  const errors = [];
  for (const bad of ['abc', '5-2', '2, 9', ' ']) {
    await win.fill(`${D} [name=range]`, bad);
    await go();
    await until(() => document.querySelector('#print-dialog .print-status').classList.contains('err') && !document.querySelector('#print-dialog .primary').disabled);
    errors.push(await status());
  }
  check('잘못 쓴 쪽 범위는 이유를 알려 주고 인쇄하지 않음', /읽을 수 없어요/.test(errors[0]) && /커요/.test(errors[1]) && /5쪽까지/.test(errors[2]) && /써 주세요/.test(errors[3]) && !fs.existsSync(out), errors.join(' | '));
  await win.click(`${D} [data-act=cancel]`);
  await win.click('.toolbar [data-cmd=print]');
  check('도구줄 [인쇄] 버튼', await win.waitForSelector(`${D}[open]`).then(() => true, () => false));

  // ---- 원문, 쪽 범위, 해상도, 방향이 다른 쪽 ----
  const r1 = await print({ range: '1-2, 4' });
  const [im1, im3] = [await image(1), await image(3)];
  check('쪽 범위 "1-2, 4": 종이 3장, 빈 종이 없음 (A4·Letter)', r1.job.sheets.length === 3 && r1.a4.length === 3 && r1.letter.length === 3, `${r1.a4.length}장, ${r1.letter.length}장`);
  check('화면 배율과 관계없이 300dpi로 새로 그림', near(im1.w, 2479) && near(im1.h, 3508), `${im1.w}×${im1.h}`);
  check('가로 쪽은 세로 종이에 맞게 돌림', !r1.job.opts.landscape && im3.w < im3.h, `${im3.w}×${im3.h}`);
  const o = r1.job.options;
  check('프린터·매수·양면·용지는 정하지 않고 Windows 인쇄 창을 씀', o.silent === false && !['deviceName', 'copies', 'duplexMode', 'pageSize'].some((k) => k in o) && o.margins.marginType === 'printableArea', JSON.stringify(o));
  check('인쇄 뒤 임시 파일을 지우고 숨은 창도 닫음', leftovers().length === 0 && (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 1);
  for (const [name, size] of [['A4.pdf', { w: 595, h: 842 }], ['Letter.pdf', { w: 612, h: 792 }]]) {
    const b = await inkBox(name, size);
    const k = Math.min((size.w - 34) / 595, (size.h - 34) / 842);
    check(`${name.slice(0, -4)} 용지: 네 모서리가 잘리지 않고 비율 그대로 가운데`, fits(b, size, 591 * k, 838 * k), fmt(b));
  }

  await open(mixed);
  const r2 = await print({ range: '4' });
  check('가로 쪽만 인쇄하면 종이도 가로', r2.job.opts.landscape && r2.a4.length === 1 && r2.a4[0].w > r2.a4[0].h, JSON.stringify([r2.a4[0].w, r2.a4[0].h]));
  await print({ range: '5' });
  const small = await inkBox('A4.pdf', { w: 595, h: 842 });
  check('작은 쪽(A5)은 억지로 키우지 않고 원래 크기', fits(small, { w: 595, h: 842 }, 416, 591), fmt(small));

  // ---- 하이라이트·메모 ----
  await open(mixed);
  await win.evaluate(async () => {
    const id = (await window.api.listLibrary()).find((i) => i.doc.fileName === 'mixed.pdf').doc.id;
    const add = (x) => window.api.addAnnotation({ docId: id, page: 1, kind: 'note', color: '#ffd54f', text: '', note: '', rects: [], ...x });
    await add({ text: 'Learners solve', note: '첫 메모 <b>태그</b>', ko: '학습자는 문제를 푼다', rects: [{ x: 0.1, y: 0.5, w: 0.3, h: 0.02 }] });
    await add({ note: '쪽에 붙인 메모', rects: [{ x: 0.6, y: 0.7, w: 0.02, h: 0.02 }] });
    await add({ page: 2, text: 'other page', note: '둘째 쪽 메모', rects: [{ x: 0.1, y: 0.5, w: 0.3, h: 0.02 }] });
  });
  const plain = await print({ range: '1' });
  const imPlain = await image(1);
  const noted = await print({ range: '1', notes: true });
  const imNoted = await image(1);
  const noteText = noted.a4[1]?.text.replace(/\s/g, '') ?? '';
  check('메모 표시를 끄면 원본 그대로', plain.a4.length === 1 && imPlain.yellow === 0, `노란 점 ${imPlain.yellow}`);
  check('켜면 하이라이트가 찍히고, 인쇄한 쪽의 메모만 (번역과 함께) 맨 뒤 목록에', imNoted.yellow > 10000 && noted.a4.length === 2 && noteText.includes('첫메모<b>태그</b>') && noteText.includes('학습자는문제를푼다') && noteText.includes('쪽에붙인메모') && !noteText.includes('둘째쪽메모'), `노란 점 ${imNoted.yellow}, ${noteText}`);

  // ---- 번역본 (가짜 번역) ----
  await win.click('#btn-translate');
  await win.check('#translate-dialog [name=reviewFirst]'); // 용어집을 확인하는 흐름
  await win.click('#translate-dialog [data-act=prepare]');
  await until(() => !!document.querySelector('#translate-dialog [name=glossary]'), null, 60000);
  await win.click('#translate-dialog [data-act=start]');
  await until(() => /✓/.test(document.getElementById('btn-translate').textContent), null, 120000);
  await win.evaluate(() => document.getElementById('translate-dialog').close());
  await until(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page').length === 5);
  await win.waitForTimeout(1500);
  await win.click('#viewer-ko', { position: { x: 5, y: 200 } });
  await openPrint();
  check('나란히 보기에서 한국어 창을 고른 상태면 기본이 번역본', (await win.isEnabled(`${D} [name=side][value=ko]`)) && (await win.isChecked(`${D} [name=side][value=ko]`)));
  const r3 = await print({ side: 'both', range: '1-3' });
  const imgs = [];
  for (let i = 1; i <= 6; i++) imgs.push(await image(i));
  check('원문과 번역본 모두: 원문 3장 다음 번역본 3장', r3.job.sheets.length === 6 && r3.a4.length === 6 && imgs.slice(0, 3).every((x) => x.red > 5000), imgs.map((x) => x.red).join(', '));
  check('번역본에는 덮인 원문(빨간 글자)이 한 점도 비치지 않고 번역문이 찍힘', imgs.slice(3).every((x) => x.red === 0 && x.dark > imgs[0].dark + 2000), imgs.map((x) => `빨강 ${x.red}/검정 ${x.dark}${x.redAt ? ` @${x.redAt}` : ''}`).join(', '));
  const koText = await readPdf(path.join(docs, 'mixed(KO).pdf'));
  check('인쇄물에는 숨은 원문 글자 정보도 없음 (번역본 PDF에는 있음)', /Learners/.test(koText[0].text) && r3.a4.every((p) => !p.text.trim()));

  // ---- 라이브러리 우클릭, 없는·잠긴 파일 ----
  await open(gone);
  await send('menu:command', 'home');
  await until(() => document.body.dataset.view === 'home');
  await win.click('[data-view-mode=cards]');
  // 카드에는 파일 이름이 아니라 PDF에서 찾은 제목이 나올 수 있어 문서 ID로 찾는다
  const idOf = (name) => win.evaluate(async (n) => (await window.api.listLibrary()).find((i) => i.doc.fileName === n).doc.id, name);
  const [mixedId, goneId] = [await idOf('mixed.pdf'), await idOf('gone.pdf')];
  await win.click(`#lib-cards [data-id="${mixedId}"] h3`, { button: 'right' });
  await win.click('#ctx-menu [data-menu=print]');
  await win.waitForSelector(`${D}[open]`);
  check('라이브러리 카드 우클릭 → 인쇄 (현재 쪽은 흐리게, 번역본 고를 수 있음)', /mixed\.pdf/.test(await win.textContent(`${D} .print-doc`)) && (await win.isDisabled(`${D} [name=pages][value=current]`)) && (await win.isEnabled(`${D} [name=side][value=ko]`)));
  await win.click(`${D} [data-act=cancel]`);
  await win.click('[data-view-mode=list]');
  const openGone = async () => {
    await win.click(`#lib-table tr[data-id="${goneId}"] td.title`, { button: 'right' });
    await win.click('#ctx-menu [data-menu=print]');
    await win.waitForSelector(`${D}[open]`);
    await go();
    await until(() => document.querySelector('#print-dialog .print-status').classList.contains('err'));
    const s = await status();
    await win.click(`${D} [data-act=cancel]`);
    return s;
  };
  const ps = await lock(gone);
  const lockedMsg = await openGone();
  ps.kill();
  await new Promise((r) => setTimeout(r, 800));
  check('잠긴 파일 안내 (목록 우클릭)', /다른 프로그램이 이 PDF를 잠그고/.test(lockedMsg) && !/EBUSY|Error/.test(lockedMsg), lockedMsg);
  fs.rmSync(gone);
  const goneMsg = await openGone();
  check('없어진 파일 안내', /PDF 파일을 찾을 수 없어요/.test(goneMsg) && !/ENOENT|Error/.test(goneMsg), goneMsg);

  // ---- 긴 문서: 취소와 정리, 걸리는 시간 ----
  await open(long);
  fs.rmSync(out, { recursive: true, force: true });
  await openPrint();
  await go();
  await until(() => /인쇄 준비 중 [3-9]\//.test(document.querySelector('#print-dialog .print-status').textContent));
  const preparing = await status();
  await win.click(`${D} [data-act=cancel]`);
  await until(() => !document.querySelector('#print-dialog .primary').disabled);
  check('준비하는 동안 진행이 보이고, 취소하면 인쇄하지 않고 임시 파일도 지움', /\/70쪽 \(200dpi\)/.test(preparing) && /취소했어요/.test(await status()) && !fs.existsSync(out) && leftovers().length === 0, `${preparing} → ${await status()}`);
  const t0 = Date.now();
  const r4 = await print();
  check('70쪽도 끝까지 (빈 종이 없음)', r4.job.sheets.length === 70 && r4.a4.length === 70 && r4.letter.length === 70, `준비와 파일 뽑기(두 용지) ${((Date.now() - t0) / 1000).toFixed(1)}초`);
  // 번역문은 글자색 자체가 살짝 푸른 검정이라, 완전히 검은 글자만 있는 이 문서로 잰다
  const black = await image(1);
  check('검은 글자 둘레에 색 테두리가 없음 (색 있는 점 0)', black.dark > 5000 && black.tinted === 0, `검정 ${black.dark}, 색 ${black.tinted}`);
  check('인쇄용 창이 한 번도 화면에 보이지 않음', (await app.evaluate(() => globalThis.shownWindows)) === 0);

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
