// 논문 요약·내 연구 메모·서지 창 옮기기: 처음 열 때 저절로 만들기(끌 수 있음), 고친 칸 지키기, 근거 쪽, AI 제안은 눌러야 메모에,
// 만드는 동안 논문을 바꿔도 섞이지 않기, 창은 언제나 프로그램 창 안에, 자리·크기 기억, 보통 창 크기에서 스크롤 없음(글자 크기·밝기별).
// Claude는 가짜이고, 보낸 글은 globalThis.testPrompts로 확인한다. 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/summary-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>
//   PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더, SUMMARY_SHOTS: 화면 그림을 남길 폴더
const { _electron: electron } = require('playwright-core');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
const shots = process.env.SUMMARY_SHOTS;
fs.mkdirSync(docs, { recursive: true });
const file = (n) => path.join(docs, `${n}.pdf`);

async function makePdf(name, word) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.TimesRoman);
  for (let i = 1; i <= 4; i++) {
    const p = d.addPage([595, 842]);
    for (let l = 0; l < 20; l++) p.drawText(`${word} study on page ${i} explains how students learn with models, part ${l + 1}.`, { x: 60, y: 780 - l * 18, size: 11, font });
  }
  fs.writeFileSync(file(name), await d.save());
}

(async () => {
  fs.copyFileSync(path.join(fixtures, 'nature14539.pdf'), file('first'));
  fs.copyFileSync(path.join(fixtures, '다운로드_123.pdf'), file('second'));
  await makePdf('old', 'Alpha');
  await makePdf('other', 'Beta');
  await makePdf('fails', 'FAKESUMMARYFAIL');
  fs.writeFileSync(file('scan'), await (async () => {
    const d = await PDFDocument.create();
    d.addPage([595, 842]);
    return d.save();
  })());

  const launch = () =>
    electron.launch({
      executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
      args: [process.env.PAPER_READER_APP_DIR || project],
      env: { ...process.env, PAPER_READER_DATA_DIR: path.join(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_FAKE_TRANSLATE: '1' },
    });
  const app = await launch();
  const win = await app.firstWindow();
  win.setDefaultTimeout(10000);
  win.on('pageerror', (e) => check('화면 오류 없음', false, e.message));
  const isHidden = () =>
    app.evaluate(({ BrowserWindow, screen }) => {
      const w = BrowserWindow.getAllWindows()[0];
      const b = w.getBounds();
      const onScreen = screen.getAllDisplays().some(({ bounds: x }) => b.x < x.x + x.width && b.x + b.width > x.x && b.y < x.y + x.height && b.y + b.height > x.y);
      return !onScreen && w.getOpacity() === 0 && !w.isFocused() && !w.isFocusable();
    });
  const hidden = await isHidden();
  check('시험 창이 화면에 안 보이고 포커스를 받지 않음', hidden);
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
  // 사용자가 처음 켰을 때(1400×900)의 안쪽 크기. 시험 창은 화면 배율에 따라 정한 크기와 조금 다르게 바뀌므로, 실제 크기를 재서 맞춘다
  const usual = await win.evaluate(() => [innerWidth, innerHeight]);
  const resize = async (w, h) => {
    let [x, y] = [w, h];
    for (let k = 0; k < 4; k++) {
      await app.evaluate(({ BrowserWindow }, [a, b]) => BrowserWindow.getAllWindows()[0].setContentSize(a, b), [x, y]);
      await win.waitForTimeout(250);
      const [iw, ih] = await win.evaluate(() => [innerWidth, innerHeight]);
      if (Math.abs(iw - w) < 3 && Math.abs(ih - h) < 3) return;
      x += w - iw;
      y += h - ih;
    }
    check(`시험 창을 ${w}×${h}로 바꿈 (시험 조건)`, false, (await win.evaluate(() => [innerWidth, innerHeight])).join('×'));
  };
  const go = async (n) => {
    await send('documents:open-path-event', file(n));
    if (!(await until((x) => document.getElementById('doc-title').textContent === x, `${n}.pdf`))) throw new Error(`열리지 않음: ${n}`);
  };
  const openInfo = async () => {
    await win.waitForTimeout(300);
    await send('menu:command', 'paper-info');
    await win.waitForSelector('#paper-dialog[open]');
  };
  const D = '#paper-dialog[open]';
  const val = (n) => win.inputValue(`#paper-dialog [name=${n}]`);
  const prompts = () => app.evaluate(() => (globalThis.testPrompts ?? []).filter((p) => p.includes('<summary_request/>')));
  const summaryOf = (id) => win.evaluate((x) => window.api.getSummary(x), id);
  const idle = () => until(() => !document.querySelector('#paper-dialog .pd-sum').classList.contains('busy'));
  const shot = async (name) => {
    if (shots) await win.screenshot({ path: path.join(shots, `${name}.png`) });
  };

  // ---- 1. 처음 열 때 저절로 만들기 ----
  await go('first');
  await win.waitForSelector(D, { timeout: 30000 });
  const made = await until(() => document.querySelector('#paper-dialog [name=sumBackground]').value.includes('[시험]'));
  check('논문을 처음 열면 서지 창과 함께 요약을 저절로 만듦', made && (await prompts()).length === 1, String((await prompts()).length));
  check('내 연구 주제가 없으면 보내지 않음', !(await prompts())[0].includes('<my_research>'));
  check('절차는 → 로, 키워드는 쉼표로', (await val('sumProcedure')) === '대상 모집 → 수업 적용 → 설문 → 분석' && (await val('sumMethod')).startsWith('설문 30명, 면담, '), await val('sumProcedure'));
  check('의외의 결과가 없으면 "없음"', (await val('sumSurprise')) === '없음');
  check('저절로 메모에 넣지 않음', (await val('sumMemo')) === '');
  check('주제가 없으면 의의만 제안하고, 주제를 적으라고 안내', (await win.isVisible(`${D} [data-ai=significance]`)) && !(await win.isVisible(`${D} [data-ai=connection]`)) && /내 연구 주제/.test(await win.textContent(`${D} .pd-ai-note`)));
  const firstId = await win.evaluate(async () => (await window.api.listLibrary()).find((x) => x.doc.fileName === 'first.pdf').doc.id);

  // ---- 2. 보통 창 크기에서 스크롤 없음 (AI 제안 두 개까지, 글자 크기·밝기별) ----
  await win.evaluate(async () => {
    await window.api.setPreference('myResearch', '초등 AI 교육에서 생성형 AI 수업의 효과');
    await window.api.createCollection('선행연구', null);
  });
  await win.click(`${D} button[value=later]`);
  await openInfo();
  await win.click(`${D} [data-act=summarize]`);
  check('누르는 즉시 만드는 중 표시, 버튼 잠금', await win.isDisabled('#paper-dialog [data-act=summarize]'));
  await idle();
  const last = (await prompts()).at(-1);
  check('주제를 적으면 주제를 보내고 연결도 제안', last.includes('<my_research>') && (await win.isVisible(`${D} [data-ai=connection]`)));
  const measure = () =>
    win.evaluate(() => {
      const d = document.getElementById('paper-dialog');
      const r = d.getBoundingClientRect();
      const cut = [...d.querySelectorAll('.pd-left, .pd-right, form')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className || e.tagName);
      return {
        scroll: d.scrollHeight - d.clientHeight,
        inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5,
        h: Math.round(r.height),
        w: Math.round(r.width),
        top: Math.round(r.top),
        win: `${innerWidth}x${innerHeight}`,
        cut,
        cols: Math.abs(d.querySelector('.pd-left').getBoundingClientRect().top - d.querySelector('.pd-right').getBoundingClientRect().top) < 2,
      };
    });
  const normal = [Math.min(usual[0], 1384), Math.min(usual[1], 841)];
  console.log('처음 켠 창의 안쪽 크기', usual.join('×'), '→ 시험', normal.join('×'));
  await resize(...normal);
  /** 설정 창과 같은 길로 바꾸고, 화면에 정말 적용됐는지(확대 배율까지) 확인한다 */
  const setLook = async (theme, size) => {
    await win.evaluate(async ([t, s]) => {
      await window.api.setPreference('theme', t);
      window.dispatchEvent(new CustomEvent('app:settings-changed', { detail: await window.api.setPreference('textSize', s) ?? (await window.api.getSettings()) }));
    }, [theme, size]);
    const now = await win.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.textSize, document.getElementById('paper-dialog').currentCSSZoom]);
    const zoom = { small: 0.92, normal: 1, large: 1.14 }[size];
    check(`설정이 화면에 적용됨 (시험 조건: ${theme}, ${size})`, now[0] === theme && now[1] === size && Math.abs(now[2] - zoom) < 0.01, now.join());
  };
  for (const theme of ['light', 'dark']) {
    for (const size of ['small', 'normal', 'large']) {
      await setLook(theme, size);
      await win.evaluate(() => window.dispatchEvent(new Event('resize')));
      await win.waitForTimeout(200);
      const m = await measure();
      check(`보통 창에서 두 단, 스크롤 없음, 창 안에 있음 (${theme}, 글자 ${size})`, m.scroll <= 1 && m.inside && m.cols && !m.cut.length, JSON.stringify(m));
      await shot(`${theme}-${size}`);
    }
    // 글자와 바탕의 밝기 차이 (3 미만이면 읽기 어렵다). 투명한 바탕은 뒤의 바탕으로 본다
    const faint = await win.evaluate(() => {
      const rgb = (c) => {
        const x = document.createElement('canvas').getContext('2d');
        x.fillStyle = c;
        x.fillRect(0, 0, 1, 1);
        return [...x.getImageData(0, 0, 1, 1).data];
      };
      const lum = (c) => c.slice(0, 3).map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
      const out = [];
      for (const e of document.querySelectorAll('#paper-dialog :is(button, h3, label, p, small, b, textarea, input, legend, span)')) {
        if (e.disabled || !e.offsetParent || !(e.value || [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()))) continue;
        let bg = [0, 0, 0, 0];
        for (let p = e; p && bg[3] < 255; p = p.parentElement) bg = rgb(getComputedStyle(p).backgroundColor);
        const [a, b] = [lum(rgb(getComputedStyle(e).color)), lum(bg)];
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        if (ratio < 3) out.push(`${e.className || e.name || e.tagName}:${ratio.toFixed(1)}`);
      }
      return out;
    });
    check(`서지 창의 글자가 바탕과 구분됨 (${theme})`, !faint.length, faint.join(', '));
  }
  await setLook('light', 'normal');
  await win.evaluate(() => window.dispatchEvent(new Event('resize')));

  // ---- 3. 작은 창: 한 단으로, 창 밖으로 나가지 않고, [적용]은 늘 보임 ----
  await resize(820, 600);
  const small = await measure();
  const applySeen = await win.evaluate(() => {
    const b = document.querySelector('#paper-dialog button[value=apply]');
    const r = b.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b;
  });
  check('작은 창: 한 단, 창 안에 있고 [적용]이 보임', small.inside && !small.cols && !small.cut.length && applySeen, JSON.stringify({ ...small, applySeen }));
  await shot('small');
  await resize(...normal);

  // ---- 4. 옮기기·크기·기억 ----
  const rect = () => win.evaluate(() => document.getElementById('paper-dialog').getBoundingClientRect().toJSON());
  const near = (a, b) => ['x', 'y', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) < 2);
  const start = await rect();
  const drag = async (x, y, tx, ty) => {
    await win.mouse.move(x, y);
    await win.mouse.down();
    await win.mouse.move((x + tx) / 2, (y + ty) / 2, { steps: 4 });
    await win.mouse.move(tx, ty, { steps: 4 });
    await win.mouse.up();
    await win.waitForTimeout(150);
  };
  const grip = (r) => [r.x + r.width / 2, r.y + 22];
  await drag(...grip(start), grip(start)[0] - 120, grip(start)[1] - 30);
  const moved = await rect();
  check('제목 줄을 끌면 옮겨짐', Math.abs(moved.x - (start.x - 120)) < 3 && moved.y < start.y, `${start.x},${start.y} → ${moved.x},${moved.y}`);
  for (const [tx, ty] of [[2, 2], [normal[0] - 4, normal[1] - 3]]) {
    await drag(...grip(await rect()), tx, ty);
    const m = await measure();
    check(`구석(${tx},${ty})까지 끌어도 창 전체가 안에 있고 스크롤이 생기지 않음`, m.inside && m.scroll <= 1, JSON.stringify(m));
  }
  let r = await rect();
  await drag(...grip(r), grip(r)[0] - 100, grip(r)[1] - 10);
  r = await rect();
  await drag(r.right - 4, r.bottom - 4, r.right - 104, r.bottom - 4);
  const sized = await rect();
  check('모서리를 끌면 크기가 바뀜 (왼쪽 위는 그대로)', Math.abs(sized.width - (r.width - 100)) < 8 && Math.abs(sized.x - r.x) < 2, `${r.width} → ${sized.width}`);
  await win.click(`${D} button[value=later]`);
  await openInfo();
  check('닫았다 열어도 자리·크기를 기억', near(await rect(), sized), JSON.stringify([sized, await rect()]));
  await resize(700, 560);
  check('프로그램 창을 줄이면 안으로 들어옴', (await measure()).inside, JSON.stringify(await measure()));
  await resize(...normal);
  check('프로그램 창을 다시 키우면 정한 자리·크기로 (줄인 크기를 기억하지 않음)', near(await rect(), sized), JSON.stringify([sized, await rect()]));
  await win.mouse.dblclick(...grip(sized));
  await win.waitForTimeout(200);
  check('제목 줄을 두 번 누르면 처음 자리·크기로', near(await rect(), start), JSON.stringify([start, await rect()]));

  // ---- 5. 고친 칸 지키기, 괄호 안 쉼표 ----
  await win.fill(`${D} [name=sumTheory]`, '스스로 배우는 힘(자기조절학습, SRL), 구성주의');
  await win.fill(`${D} [name=sumSurprise]`, '내가 고친 결과');
  await until(async (id) => (await window.api.getSummary(id)).surprise === '내가 고친 결과', firstId);
  let s = await summaryOf(firstId);
  check('괄호 안 쉼표로는 키워드를 나누지 않음', JSON.stringify(s.theory) === JSON.stringify(['스스로 배우는 힘(자기조절학습, SRL)', '구성주의']), JSON.stringify(s.theory));
  check('고친 칸만 "고침"으로 기록', [...s.edited].sort().join() === 'surprise,theory', s.edited.join());
  await win.click(`${D} [data-act=summarize]`);
  await win.fill(`${D} [name=sumBackground]`, '만드는 동안 고친 배경');
  await idle();
  s = await summaryOf(firstId);
  check('다시 만들어도 고친 칸은 그대로', s.surprise === '내가 고친 결과' && (await val('sumSurprise')) === '내가 고친 결과' && s.theory.length === 2);
  check('만드는 동안 고친 칸도 덮어쓰지 않음', s.background === '만드는 동안 고친 배경' && (await val('sumBackground')) === '만드는 동안 고친 배경', s.background);

  // ---- 6. 메모: 바로 저장, 제안은 눌러야 끝에 붙음 ----
  await win.fill(`${D} [name=sumMemo]`, '내 생각');
  await win.keyboard.press('Escape'); // [적용] 없이 바로 닫기
  await until(() => !document.getElementById('paper-dialog').open);
  check('메모는 적는 즉시 저장 (Esc로 닫아도)', (await summaryOf(firstId)).memo === '내 생각');
  await openInfo();
  await win.click(`${D} [data-ai=significance] [data-act=memo-add]`);
  await until(async (id) => (await window.api.getSummary(id)).memo.includes('의의 제안'), firstId);
  const memo = (await summaryOf(firstId)).memo;
  check('[메모에 넣기]: 메모 끝에 붙고, 쓴 글은 그대로', memo.startsWith('내 생각\n\n[시험] 이 연구의 의의 제안.') && !memo.includes('지점 제안'), JSON.stringify(memo));
  check('이미 넣은 제안은 두 번 넣지 않음', await win.isDisabled(`${D} [data-ai=significance] [data-act=memo-add]`));

  // ---- 7. 근거 쪽 ----
  const pages = await win.$$eval('#paper-dialog [data-pg=method] [data-page]', (l) => l.map((b) => b.dataset.page));
  check('근거 쪽 번호를 저장하고 보여 줌', pages.length === 2, pages.join());
  await win.click(`${D} [data-pg=method] [data-page="${pages[1]}"]`);
  check('근거 쪽을 누르면 그 쪽으로', await until((p) => document.getElementById('page-input').value === p, pages[1], 4000), await win.inputValue('#page-input'));
  await win.click(`${D} button[value=later]`);

  // ---- 8. 이미 있는 논문은 저절로 만들지 않음, 논문을 바꿔도 섞이지 않음 ----
  const ids = await win.evaluate(
    async (list) => {
      const out = {};
      for (const [k, p] of list) {
        const { doc } = await window.api.openPath(p);
        await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title: `${k} paper`, authors: [{ family: k, given: 'A' }], year: 2024, journal: 'Journal of Tests' });
        out[k] = doc.id;
      }
      return out;
    },
    ['old', 'other', 'fails', 'scan'].map((n) => [n, file(n)]),
  );
  let n = (await prompts()).length;
  await go('old');
  await openInfo();
  await win.waitForTimeout(900);
  check('이미 있는 논문은 서지 창을 열어도 저절로 만들지 않음', (await prompts()).length === n && (await summaryOf(ids.old)).status === 'none');
  await win.fill(`${D} [name=sumMemo]`, 'old의 메모');
  await win.click(`${D} [data-act=summarize]`);
  await go('other');
  check('요약·메모만 고쳤으면 "적용하지 않았어요" 알림이 없음', !(await win.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /서지 창을 닫았어요/.test(t.textContent)))));
  await openInfo();
  check('다른 논문의 칸에는 앞 논문의 요약·메모가 없음', (await val('sumBackground')) === '' && (await val('sumMemo')) === '');
  await until(async (id) => (await window.api.getSummary(id)).status === 'ok', ids.old);
  await win.waitForTimeout(300);
  check('늦게 온 요약은 자기 논문에만 저장되고 화면도 섞이지 않음', (await val('sumBackground')) === '' && (await summaryOf(ids.other)).status === 'none' && (await summaryOf(ids.old)).memo === 'old의 메모');
  await win.click(`${D} button[value=later]`);

  // ---- 9. 실패 ----
  await go('fails');
  await openInfo();
  await win.fill(`${D} [name=sumMemo]`, '지켜야 할 메모');
  await win.click(`${D} [data-act=summarize]`);
  await idle();
  check('실패하면 이유를 보여 주고 메모는 그대로', /시험용 요약 실패/.test(await win.textContent(`${D} .pd-sum-status`)) && (await summaryOf(ids.fails)).memo === '지켜야 할 메모');
  await win.click(`${D} button[value=later]`);
  await go('scan');
  await openInfo();
  n = (await prompts()).length;
  await win.click(`${D} [data-act=summarize]`);
  await idle();
  check('글자가 없는 PDF는 Claude를 부르지 않고 이유를 알림', /글자를 읽을 수 없어/.test(await win.textContent(`${D} .pd-sum-status`)) && (await prompts()).length === n);
  await win.click(`${D} button[value=later]`);

  // ---- 10. 저절로 만들기 끄기, 다시 켠 뒤에도 남아 있음 ----
  await send('menu:command', 'settings');
  await win.waitForSelector('#settings-dialog[open]');
  await win.uncheck('#settings-dialog [name=autoSummary]');
  await until(async () => (await window.api.getSettings()).autoSummary === false);
  await win.click('#settings-dialog menu button[value=close]');
  n = (await prompts()).length;
  await go('second');
  await win.waitForSelector(D, { timeout: 30000 });
  await win.waitForTimeout(1200);
  check('설정에서 끄면 처음 여는 논문도 저절로 만들지 않음', (await prompts()).length === n);
  await win.click(`${D} button[value=later]`);
  await app.close();

  const again = await launch();
  const w2 = await again.firstWindow();
  await w2.waitForSelector('#lib-table', { state: 'attached' });
  const kept = await w2.evaluate((id) => window.api.getSummary(id), firstId);
  check('앱을 다시 켜도 요약·메모·고친 표시가 남아 있음', kept.memo === memo && kept.edited.length === 3 && kept.status === 'ok', JSON.stringify(kept.edited));
  await again.close();

  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
