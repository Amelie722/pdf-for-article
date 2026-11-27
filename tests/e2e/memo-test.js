// E2E_CLAUDE=1 이면 실제 Claude 호출(구독 사용량 조금)까지 시험한다. 없으면 그 부분은 건너뛴다.
const WITH_CLAUDE = process.env.E2E_CLAUDE === '1';
const FAKE = process.env.PAPER_READER_FAKE_TRANSLATE === '1';
// 하이라이트 없는 메모(메모만·붙임 메모) + 근거 따라가기 시 번역본 표시
const { _electron: electron } = require('playwright-core');
const path = require('path');
const [project, dataDir, pdfPath] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
(async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir } });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  win.on('dialog', (d) => d.accept());
  await win.waitForSelector('#lib-table', { state: 'attached' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1600, 1000));
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  const until = async (fn, ms = 30000, arg) => { const end = Date.now() + ms; while (Date.now() < end) { if (await win.evaluate(fn, arg)) return; await win.waitForTimeout(250); } throw new Error('timeout ' + fn.toString().slice(0, 80)); };
  // 앞 시험에서 읽던 쪽으로 이어 열리므로(이어 읽기), 번역본이 열리면 첫 쪽으로 돌아가서 확인한다
  await until(() => document.body.dataset.split === 'both' && document.querySelectorAll('#viewer-ko .page').length > 0);
  await win.waitForTimeout(800);
  await win.evaluate(() => { document.getElementById('viewer').scrollTop = 0; document.getElementById('viewer-ko').scrollTop = 0; });
  await until(() => !!document.querySelector('#viewer-ko .page[data-page="1"] .textLayer span'));
  await win.waitForTimeout(1500);
  if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');
  const anns = () => win.evaluate(async () => window.api.listAnnotations((await window.api.listLibrary())[0].doc.id));
  // 앞 시험에서 읽던 쪽으로 이어 열리므로 첫 쪽으로 돌아간다
  await win.evaluate(() => { document.getElementById('viewer').scrollTop = 0; document.getElementById('viewer-ko').scrollTop = 0; });
  await win.waitForTimeout(600);

  // ---- 메모만 (원문에서) ----
  await win.evaluate(() => {
    const spans = [...document.querySelectorAll('#viewer .page[data-page="1"] .textLayer span')].filter((s) => s.textContent.trim().length > 3);
    const rg = document.createRange();
    rg.setStart(spans[12].firstChild, 0);
    rg.setEnd(spans[13].firstChild, spans[13].textContent.length);
    getSelection().removeAllRanges();
    getSelection().addRange(rg);
    document.getElementById('viewer').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await win.waitForSelector('#selection-toolbar:not([hidden]) [data-action=note-only]');
  await win.click('#selection-toolbar [data-action=note-only]');
  await win.fill('#note-dialog textarea', '색 없이 남긴 메모');
  await win.click('#note-dialog button[value=save]');
  await win.waitForTimeout(700);
  const a1 = await anns();
  const only = a1.filter((a) => a.note === '색 없이 남긴 메모');
  check('[메모만]: 색 없이 메모 (원문·번역 양쪽)', only.length === 2 && only.every((a) => a.color === 'none'), only.map((a) => `${a.side}:${a.color}`).join(' '));
  check('[메모만]: 밑줄로 표시', (await win.locator('#viewer .hl-noteonly').count()) > 0 && (await win.locator('#viewer-ko .hl-noteonly').count()) > 0);

  // ---- 우클릭 → 여기에 메모 (번역본에서) ----
  const kb = await win.locator('#viewer-ko .page[data-page="1"]').boundingBox();
  await win.mouse.click(kb.x + kb.width * 0.8, kb.y + kb.height * 0.3, { button: 'right' });
  await win.waitForSelector('.pin-menu:not([hidden])');
  await win.click('.pin-menu [data-act=pin]');
  await win.fill('#note-dialog textarea', '여기에 붙인 메모');
  await win.click('#note-dialog button[value=save]');
  await win.waitForTimeout(700);
  const pins = (await anns()).filter((a) => a.note === '여기에 붙인 메모');
  check('우클릭 → 여기에 메모 (글자 선택 없이, 양쪽)', pins.length === 2 && pins.every((a) => a.text === ''), pins.map((a) => a.side).join(','));
  check('붙임 메모 📝 표시', (await win.locator('#viewer .hl-pin').count()) === 1 && (await win.locator('#viewer-ko .hl-pin').count()) === 1);
  check('목록 카드에 "쪽 위치에 붙인 메모"', (await win.locator('#annotation-list .pin-label').count()) === 1);
  await win.screenshot({ path: path.join(path.dirname(dataDir), 'memo.png'), timeout: 8000 }).catch(() => {});
  await win.locator('body').click({ position: { x: 3, y: 3 } }).catch(() => {});
  await win.keyboard.press('Control+z');
  await win.waitForTimeout(600);
  check('Ctrl+Z: 붙임 메모 취소', (await anns()).filter((a) => a.note === '여기에 붙인 메모').length === 0);

  if (WITH_CLAUDE) {
  // ---- 근거 따라가기 → 번역본에도 표시 (실제 질문 1번) ----
  await win.click('[data-cmd=ask]');
  await win.fill('#ask-form textarea', '이 논문의 초록에서 연구 목적을 한 문장으로 알려 주세요.');
  await win.press('#ask-form textarea', 'Enter');
  await until(() => !document.querySelector('#ask-log .msg.pending') && (!!document.querySelector('#ask-log .msg.error') || !!document.querySelector('#ask-log .msg.assistant .cite-chip')), 240000);
  if (await win.locator('#ask-log .msg.assistant .cite-chip').count()) {
    await win.locator('#ask-log .msg.assistant .cite-list .cite-chip').first().click();
    await win.waitForSelector('.cite-pop', { timeout: 20000 });
    await win.waitForTimeout(800);
    const o = await win.locator('#viewer .hl-cite').count();
    const k = await win.locator('#viewer-ko .hl-cite').count();
    check('근거 클릭 → 원문과 번역본 모두 표시', o > 0 && k > 0, `원문 ${o}개, 번역본 ${k}개 · ${await win.textContent('.cite-pop .cite-hint').catch(() => '')}`);
    await win.locator('.cite-pop button', { hasText: '하이라이트로 저장' }).click();
    await win.waitForTimeout(700);
    const linked = (await anns()).filter((a) => a.linkId && a.color === '#ffd54f');
    check('근거 하이라이트 저장 → 원문·번역 양쪽 연결', linked.length === 2 && new Set(linked.map((a) => a.side)).size === 2, linked.map((a) => a.side).join(','));
  } else {
    check('근거 답변 받기', false, await win.textContent('#ask-log').catch(() => ''));
  }
  } else console.log('SKIP 근거 따라가기 (E2E_CLAUDE=1이면 시험)');
  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
})().catch((e) => { console.error(String(e.stack || e).slice(0, 400)); process.exit(2); });
