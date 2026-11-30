// E2E_CLAUDE=1 이면 실제 Claude 호출(구독 사용량 조금)까지 시험한다. 없으면 그 부분은 건너뛴다.
const WITH_CLAUDE = process.env.E2E_CLAUDE === '1';
const FAKE = process.env.PAPER_READER_FAKE_TRANSLATE === '1';
// 3단계 번역 실제 검증: 3쪽 논문 → 용어집 → 번역 → 번역본 PDF → 나란히 보기 → 양쪽 연결 하이라이트·메모
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const project = process.argv[2];
const work = process.argv[3];
const pdfPath = process.argv[4];
const shots = path.join(work, 'shots');
const data = path.join(work, 'data');
fs.mkdirSync(shots, { recursive: true });
const results = [];
const skipInFake = /^(용어집 생성|용어집: 논문 분야|\[번역\] 버튼 %|번역이 끝난 쪽은)/;
const check = (name, ok, detail = '') => {
  if (FAKE && skipInFake.test(name)) return console.log('SKIP', name, '(가짜 번역)');
  results.push({ name, ok });
  console.log(ok ? 'PASS' : 'FAIL', name, detail);
};

(async () => {
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: data },
  });
  app.process().stdout.on('data', (d) => process.stdout.write(`[main] ${d}`));
  app.process().stderr.on('data', (d) => process.stdout.write(`[main!] ${d}`));
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  win.on('console', (m) => m.type() === 'error' && console.log('[renderer!]', m.text()));
  win.on('dialog', (d) => d.accept());
  const until = async (fn, ms = 15000, arg) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await win.evaluate(fn, arg)) return;
      await win.waitForTimeout(300);
    }
    throw new Error('시간 초과: ' + fn.toString().slice(0, 120));
  };
  const shot = (n) => win.screenshot({ path: path.join(shots, n), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
  await win.setViewportSize?.({ width: 1600, height: 1000 }).catch(() => {});
  await win.waitForSelector('#lib-table', { state: 'attached' });

  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  await until(() => document.body.dataset.view === 'reader');
  // 논문 확인 창이 뜨면 '나중에' (인터넷 서지 찾기가 끝난 뒤에 뜨므로 시간을 정해 두지 않고 기다린다)
  await win.waitForSelector('#paper-dialog[open]', { timeout: 40000 }).catch(() => undefined);
  if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');

  // ---- 번역 시작 → 용어집 ----
  const t0 = Date.now();
  await win.click('#btn-translate');
  await win.waitForSelector('#translate-dialog[open]');
  await win.check('#translate-dialog [name=reviewFirst]'); // 용어집을 확인하는 흐름
  await win.click('#translate-dialog [data-act=prepare]');
  // 용어집 단계: 단계 표시·움직이는 막대·경과 시간
  await until(() => /용어집 만들기/.test(document.querySelector('#translate-dialog .tr-steps li.now')?.textContent ?? ''), 30000).catch(() => {});
  const gStage = await win.textContent('#translate-dialog .tr-body').catch(() => '');
  check('용어집 단계 표시 (단계·경과 시간)', /② 용어집 만들기/.test(gStage) && /경과 \d+:\d\d/.test(gStage) && (await win.locator('#translate-dialog .tr-progress.indeterminate').count()) === 1, gStage.replace(/\s+/g, ' ').slice(0, 140));
  await until(() => !!document.querySelector('#translate-dialog [name=glossary]') || /못했습니다/.test(document.querySelector('#translate-dialog .tr-body').textContent), 300000);
  const gl = await win.evaluate(() => [...document.querySelectorAll('#translate-dialog .gl-row')].map((r) => `${r.querySelector('.gl-term').value} => ${r.querySelector('.gl-ko').value}`).join('\n'));
  check('용어집 생성 (표로 보여 줌)', gl.split('\n').filter((l) => l.includes('=>')).length >= 5, `${gl.split('\n').length}줄, ${Math.round((Date.now() - t0) / 1000)}초\n${gl.split('\n').slice(0, 8).join('\n')}`);
  const field = await win.inputValue('#translate-dialog [name=field]').catch(() => '');
  check('용어집: 논문 분야 판정·표시', field.trim().length >= 2, `분야: ${field}`);
  await shot('t1-glossary.png');

  // ---- 번역: 2쪽을 보고 있다가 시작 → 2쪽부터 번역되는지, 쪽마다 바로 보이는지 ----
  const t1 = Date.now();
  await win.evaluate(() => document.getElementById('viewer').scrollTo(0, document.querySelector('#viewer .page[data-page="2"]').offsetTop + 20));
  await win.waitForTimeout(500);
  await win.click('#translate-dialog [data-act=start]');
  await until(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page').length > 0, 30000);
  const pendingAtStart = await win.locator('#viewer-ko .ko-pending').count();
  check('시작하자마자 나란히 보기 + 번역 대기 표시', pendingAtStart >= 2, `대기 표시 ${pendingAtStart}쪽`);
  await shot('t1b-started.png');
  const order = [];
  const samples = [];
  for (let k = 0; k < 1500; k++) {
    const st = await win.evaluate(() => ({
      pending: [...document.querySelectorAll('#viewer-ko .ko-pending')].map((e) => Number(e.closest('.page').dataset.page)),
      pages: document.querySelectorAll('#viewer-ko .page').length,
      btn: document.getElementById('btn-translate').textContent,
    }));
    if (st.pages < 3 && !/번역본 ✓/.test(st.btn)) { await win.waitForTimeout(100); continue; } // 다시 불러오는 순간은 건너뜀
    samples.push(st);
    for (const pg of [1, 2, 3]) if (!st.pending.includes(pg) && !order.includes(pg) && st.pending.length < pendingAtStart) order.push(pg);
    if (/번역본 ✓/.test(st.btn)) break;
    await win.waitForTimeout(300);
  }
  check('번역이 끝난 쪽은 바로 번역본으로 (쪽마다)', new Set(samples.map((x) => x.pending.length)).size >= 3, `대기 쪽 수 변화: ${[...new Set(samples.map((x) => x.pending.length))].join(' → ')}`);
  check('보고 있던 2쪽부터 번역', order[0] === 2, `번역된 순서: ${order.join(' → ')}`);
  const pcts = [...new Set(samples.map((x) => (x.btn.match(/(\d+)%/) ?? [])[1]).filter(Boolean).map(Number))];
  check('[번역] 버튼 % 가 여러 번 움직임', pcts.length >= 3, `${pcts.join(' → ')}%`);
  await win.click('#btn-translate');
  await win.waitForSelector('#translate-dialog[open]');
  const body = await win.textContent('#translate-dialog .tr-body');
  check('번역 완료 + 번역본 저장', /번역본을 만들었습니다/.test(body), `${Math.round((Date.now() - t1) / 1000)}초 · ${body.replace(/\s+/g, ' ').slice(0, 200)}`);
  const outPath = path.join(path.dirname(pdfPath), path.basename(pdfPath, '.pdf') + '(KO).pdf');
  check('원본이름(KO).pdf 파일 생성', fs.existsSync(outPath), outPath);
  await win.click('#translate-dialog [data-act=close]');
  await win.evaluate(() => document.getElementById('viewer').scrollTo(0, 0));
  await win.waitForTimeout(500);

  // ---- 나란히 보기 ----
  await until(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page').length > 0, 30000);
  check('원문·번역 나란히 보기', true);
  await until(() => !!document.querySelector('#viewer-ko .page[data-page="1"] .textLayer span'), 15000);
  const koText = await win.evaluate(() => document.querySelector('#viewer-ko .page[data-page="1"] .textLayer').textContent);
  const hangul = (koText.match(/[가-힣]/g) ?? []).length;
  check('번역본 1쪽에 한글', hangul > 200, `한글 ${hangul}자 · 미리보기: ${koText.replace(/\s+/g, ' ').slice(0, 300)}`);
  await shot('t2-side-by-side-p1.png');
  await win.evaluate(() => document.getElementById('viewer').scrollTo(0, document.querySelector('#viewer .page[data-page="2"]').offsetTop));
  await win.waitForTimeout(800);
  // 경계 끌어서 너비 조절 → 배율은 양쪽 같게, 더블클릭하면 반반
  await win.waitForTimeout(800); // 나란히 보기 배치가 끝날 때까지
  const hb = await win.locator('#split-handle').boundingBox();
  // 왼쪽(원문)이 약 30%가 되는 위치로 끈다
  const target = await win.evaluate(() => {
    const box = document.getElementById('reader').getBoundingClientRect();
    const side = document.body.classList.contains('sidebar-hidden') ? 0 : document.getElementById('sidebar').offsetWidth;
    return box.left + (box.width - side) * 0.3;
  });
  await win.mouse.move(hb.x + 3, hb.y + 100);
  await win.mouse.down();
  await win.mouse.move(target, hb.y + 100, { steps: 6 });
  await win.mouse.up();
  await win.waitForTimeout(500);
  const afterDrag = await win.evaluate(() => ({
    l: document.getElementById('viewer').clientWidth,
    r: document.getElementById('viewer-ko').clientWidth,
    ratio: localStorage.getItem('reader.splitRatio'),
  }));
  check('경계를 끌어 너비 조절 (비율 기억)', afterDrag.r > afterDrag.l + 150 && Number(afterDrag.ratio) < 0.45, JSON.stringify(afterDrag));
  await win.dblclick('#split-handle');
  await win.waitForTimeout(500);
  const afterDbl = await win.evaluate(() => Math.abs(document.getElementById('viewer').clientWidth - document.getElementById('viewer-ko').clientWidth));
  check('경계 더블클릭 → 반반', afterDbl < 10, `폭 차이 ${afterDbl}px`);
  const syncOk = await win.evaluate(() => Math.abs(document.getElementById('viewer').scrollTop - document.getElementById('viewer-ko').scrollTop) < 5);
  check('스크롤 동기화', syncOk);
  await shot('t3-side-by-side-p2.png');

  // ---- 원문에서 하이라이트 → 번역본에도 ----
  const selectIn = (viewerId, page, from, to) =>
    win.evaluate(
      ({ viewerId, page, from, to }) => {
        const spans = [...document.querySelectorAll(`#${viewerId} .page[data-page="${page}"] .textLayer span`)].filter((s) => s.textContent.trim().length > 3);
        const a = spans[from];
        const b = spans[Math.min(to, spans.length - 1)];
        const r = document.createRange();
        r.setStart(a.firstChild, 0);
        r.setEnd(b.firstChild, b.textContent.length);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        document.getElementById(viewerId).dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return r.toString().slice(0, 80);
      },
      { viewerId, page, from, to },
    );
  await win.evaluate(() => document.getElementById('viewer').scrollTo(0, 0));
  await win.waitForTimeout(600);
  const picked = await selectIn('viewer', 1, 12, 14);
  await win.waitForSelector('#selection-toolbar:not([hidden])');
  await win.click('#selection-toolbar .swatch-lbl[data-color="#81c784"]');
  await win.waitForTimeout(700);
  const anns = await win.evaluate(async () => {
    const doc = (await window.api.listLibrary())[0].doc;
    return window.api.listAnnotations(doc.id);
  });
  const orig = anns.filter((a) => a.side === 'orig');
  const ko = anns.filter((a) => a.side === 'ko');
  check('원문 하이라이트 → 번역본에도 같은 문장', orig.length === 1 && ko.length === 1 && orig[0].linkId && orig[0].linkId === ko[0].linkId, `원문 "${picked}" → 번역 "${ko[0]?.text.slice(0, 80)}"`);
  const koMarks = await win.locator('#viewer-ko .hl').count();
  check('번역본 화면에 하이라이트 표시', koMarks > 0, `${koMarks}개`);
  await shot('t4-linked-highlight.png');

  // ---- 번역본에서 메모 → 원문에도 ----
  const picked2 = await selectIn('viewer-ko', 1, 25, 26);
  await win.waitForSelector('#selection-toolbar:not([hidden])');
  await win.click('#selection-toolbar [data-action=note]');
  await win.waitForSelector('#note-dialog[open]');
  await win.fill('#note-dialog textarea', '번역본에서 남긴 메모');
  await win.click('#note-dialog button[value=save]');
  await win.waitForTimeout(700);
  const anns2 = await win.evaluate(async () => {
    const doc = (await window.api.listLibrary())[0].doc;
    return window.api.listAnnotations(doc.id);
  });
  const notes = anns2.filter((a) => a.note === '번역본에서 남긴 메모');
  check('번역본 메모 → 원문에도 같은 메모', notes.length === 2 && notes.some((a) => a.side === 'orig') && notes[0].linkId === notes[1].linkId, `번역 "${picked2}"`);

  // ---- 색 변경·삭제 양쪽 반영 ----
  const card = win.locator('#annotation-list .card').first();
  await card.locator('[data-act=color][data-color="#f48fb1"]').click();
  await win.waitForTimeout(500);
  const anns3 = await win.evaluate(async () => window.api.listAnnotations((await window.api.listLibrary())[0].doc.id));
  const firstLink = anns3.find((a) => a.linkId)?.linkId;
  const pair = anns3.filter((a) => a.linkId === firstLink);
  check('색 변경 양쪽 반영', pair.length === 2 && pair.every((a) => a.color === pair[0].color), pair.map((a) => `${a.side}:${a.color}`).join(' '));
  check('목록에는 묶음당 카드 1장', (await win.locator('#annotation-list .card').count()) === 2);
  await shot('t5-notes-list.png');
  await win.locator('#annotation-list .card').last().locator('[data-act=delete]').click();
  await win.waitForTimeout(500);
  const anns4 = await win.evaluate(async () => window.api.listAnnotations((await window.api.listLibrary())[0].doc.id));
  check('삭제 양쪽 반영', anns4.length === 2, `${anns4.length}개 남음`);

  // ---- 보기 전환 ----
  await win.click('.split-toggle [data-split=ko]');
  await win.waitForTimeout(500);
  check('번역만 보기', !(await win.isVisible('#viewer')) && (await win.isVisible('#viewer-ko')));
  await shot('t6-ko-only.png');
  await win.click('.split-toggle [data-split=both]');

  const usage = await win.evaluate(async () => window.api.translationInfo((await window.api.listLibrary())[0].doc.id));
  console.log('USAGE', JSON.stringify(usage.usage));
  await app.close();

  // ---- 앱을 다시 켜서 논문을 열면 번역본이 같이 나오는지 ----
  const app2 = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: data },
  });
  const w2 = await app2.firstWindow();
  await w2.waitForSelector('#lib-table tbody tr[data-id]');
  await w2.locator('#lib-table tbody tr[data-id]').first().dblclick();
  const end2 = Date.now() + 30000;
  let ok2 = false;
  while (Date.now() < end2) {
    ok2 = await w2.evaluate(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page').length > 0 && !document.querySelector('#viewer-ko .ko-pending'));
    if (ok2) break;
    await w2.waitForTimeout(300);
  }
  check('다시 켜서 열면 원문·번역본 같이 (보기 방식 기억)', ok2);
  await app2.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n결과: ${results.length - failed.length}/${results.length} 통과`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
