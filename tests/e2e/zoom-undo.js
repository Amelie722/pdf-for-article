// 휠 확대·축소 속도/기준점, 휠만으로 모드, Ctrl+Z/Ctrl+Y 실행 취소 시험
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const project = process.argv[2];
const work = process.argv[3];
const pdfPath = process.argv[4];
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(ok ? 'PASS' : 'FAIL', name, detail);
};

(async () => {
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: path.join(work, 'data') },
  });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  win.on('dialog', (d) => d.accept());
  await win.waitForSelector('#lib-table', { state: 'attached' });
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  await win.waitForSelector('#viewer .page[data-page="1"] .textLayer span', { timeout: 20000 });
  await win.waitForTimeout(2500);
  if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');

  // ---- 휠 확대: 30번 연속 돌리는 데 걸리는 시간, 기준점 유지 ----
  const r = await win.evaluate(async () => {
    const c = document.getElementById('viewer');
    const box = c.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height * 0.4;
    // 기준점 아래에 있는 쪽 위 위치(비율)
    const probe = () => {
      const el = document.elementsFromPoint(x, y).find((e) => e.classList?.contains('page'));
      const b = el.getBoundingClientRect();
      return { page: el.dataset.page, fy: (y - b.top) / b.height, fx: (x - b.left) / b.width };
    };
    const before = probe();
    const s0 = Number(document.getElementById('zoom-label').textContent.replace('%', ''));
    const t0 = performance.now();
    for (let i = 0; i < 30; i++) c.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, ctrlKey: true, clientX: x, clientY: y, bubbles: true, cancelable: true }));
    await new Promise((res) => requestAnimationFrame(() => res()));
    const dt = performance.now() - t0;
    const after = probe();
    const s1 = Number(document.getElementById('zoom-label').textContent.replace('%', ''));
    await new Promise((res) => setTimeout(res, 900));
    const canvasOk = [...document.querySelectorAll('#viewer .page')].some((p) => {
      const cv = p.querySelector('canvas');
      const want = Math.min(p.clientWidth * (window.devicePixelRatio || 1), Math.sqrt(8000000 * p.clientWidth / p.clientHeight));
      return cv && cv.width >= want * 0.95;
    });
    return { dt, s0, s1, before, after, canvasOk };
  });
  check('휠 30번 확대가 빠름', r.dt < 150, `${Math.round(r.dt)}ms (배율 ${r.s0}% → ${r.s1}%)`);
  check('마우스 아래 내용이 제자리 (기준점 확대)', r.before.page === r.after.page && Math.abs(r.before.fy - r.after.fy) < 0.02, `p.${r.before.page} ${r.before.fy.toFixed(3)} → p.${r.after.page} ${r.after.fy.toFixed(3)}`);
  check('멈추면 선명하게 다시 그림', r.canvasOk);

  // ---- 휠만으로 확대 모드 ----
  const r2 = await win.evaluate(async () => {
    localStorage.setItem('reader.wheelZoom', '1');
    const c = document.getElementById('viewer');
    const s0 = document.getElementById('zoom-label').textContent;
    c.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, clientX: 600, clientY: 400, bubbles: true, cancelable: true }));
    await new Promise((res) => requestAnimationFrame(() => res()));
    const s1 = document.getElementById('zoom-label').textContent;
    localStorage.setItem('reader.wheelZoom', '0');
    return { s0, s1 };
  });
  check('설정: 휠만으로 확대·축소', r2.s0 !== r2.s1, `${r2.s0} → ${r2.s1}`);
  await win.click('[data-cmd=zoom-fit]');
  await win.waitForTimeout(800);

  // ---- 실행 취소 ----
  const count = () => win.evaluate(async () => (await window.api.listAnnotations((await window.api.listLibrary())[0].doc.id)).length);
  await win.evaluate(() => {
    const spans = [...document.querySelectorAll('#viewer .page[data-page="1"] .textLayer span')].filter((s) => s.textContent.trim().length > 3);
    const rg = document.createRange();
    rg.setStart(spans[3].firstChild, 0);
    rg.setEnd(spans[4].firstChild, spans[4].textContent.length);
    getSelection().removeAllRanges();
    getSelection().addRange(rg);
    document.getElementById('viewer').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await win.waitForSelector('#selection-toolbar:not([hidden])');
  await win.click('#selection-toolbar .swatch-lbl[data-color="#81c784"]');
  await win.waitForTimeout(500);
  const c1 = await count();
  await win.locator('body').click({ position: { x: 5, y: 5 } }).catch(() => {});
  await win.keyboard.press('Control+z');
  await win.waitForTimeout(600);
  const c2 = await count();
  const toast = await win.textContent('#undo-toast').catch(() => '');
  check('Ctrl+Z: 하이라이트 추가 취소', c1 === 1 && c2 === 0, `${c1} → ${c2} · 알림 "${toast}"`);
  await win.keyboard.press('Control+y');
  await win.waitForTimeout(600);
  check('Ctrl+Y: 다시 실행', (await count()) === 1);
  // 색 변경 → 되돌리기
  await win.locator('#annotation-list .card [data-act=color][data-color="#f48fb1"]').first().click();
  await win.waitForTimeout(400);
  await win.keyboard.press('Control+z');
  await win.waitForTimeout(500);
  const color = await win.evaluate(async () => (await window.api.listAnnotations((await window.api.listLibrary())[0].doc.id))[0].color);
  check('Ctrl+Z: 색 변경 되돌리기', color === '#81c784', color);
  // 삭제 → 되살리기
  await win.locator('#annotation-list .card [data-act=delete]').first().click();
  await win.waitForTimeout(500);
  const c3 = await count();
  await win.keyboard.press('Control+z');
  await win.waitForTimeout(600);
  check('Ctrl+Z: 삭제한 하이라이트 되살리기', c3 === 0 && (await count()) === 1);
  // 입력 칸에서는 원래 실행 취소 (앱이 가로채지 않음)
  await win.click('[data-cmd=ask]');
  await win.fill('#ask-form textarea', '테스트');
  await win.focus('#ask-form textarea');
  await win.keyboard.press('Control+z');
  await win.waitForTimeout(300);
  check('입력 칸 Ctrl+Z는 글자 되돌리기 (주석은 그대로)', (await count()) === 1);

  await app.close();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n결과: ${results.length - failed.length}/${results.length} 통과`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(String(e.stack || e).split('\n').slice(0, 6).join('\n'));
  process.exit(2);
});
