// 첫 실행 안내, 다운로드 폴더 지켜보기, 읽기 상태·이어 읽기, 서지 창은 처음 한 번만, 앱 안 확인 창
const { _electron: electron } = require('playwright-core');
const path = require('path');
const fs = require('fs');
const [project, dataDir, pdfPath] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
(async () => {
  const watchDir = path.join(path.dirname(dataDir), 'downloads');
  fs.mkdirSync(watchDir, { recursive: true });
  fs.writeFileSync(path.join(watchDir, 'old-file.pdf'), fs.readFileSync(pdfPath)); // 지켜보기 전부터 있던 파일은 넣지 않아야 함
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [process.env.PAPER_READER_APP_DIR || project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir } });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await win.waitForSelector('#lib-table', { state: 'attached' });
  const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await win.evaluate(fn)) return true; await win.waitForTimeout(200); } return false; };

  // ---- 첫 실행 안내 ----
  await until(() => !document.getElementById('lib-onboard').hidden && !!document.querySelector('.ob-step'));
  const ob = await win.evaluate(() => ({ steps: document.querySelectorAll('.ob-step').length, drop: !!document.querySelector('.ob-drop'), table: document.querySelector('.lib-table-wrap').hidden }));
  check('빈 라이브러리: 첫 실행 안내 (3단계 + 끌어다 놓기)', ob.steps === 3 && ob.drop && ob.table, JSON.stringify(ob));

  // ---- 다운로드 폴더 지켜보기 ----
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, watchDir);
  await win.evaluate(async () => {
    await window.api.chooseWatchFolder();
    await window.api.setPreference('watchEnabled', '1');
  });
  await win.waitForTimeout(1200);
  fs.writeFileSync(path.join(watchDir, 'new-paper.pdf.crdownload'), Buffer.alloc(10)); // 받는 중인 파일
  await win.waitForTimeout(300);
  fs.renameSync(path.join(watchDir, 'new-paper.pdf.crdownload'), path.join(watchDir, 'new-paper.pdf'));
  fs.writeFileSync(path.join(watchDir, 'new-paper.pdf'), fs.readFileSync(pdfPath));
  const arrived = await until(() => [...document.querySelectorAll('.toast')].some((t) => /도착/.test(t.textContent)), 15000);
  check('다운로드 폴더에 새 PDF → "도착" 알림', arrived);
  await until(() => document.querySelectorAll('#lib-table tbody tr[data-id]').length > 0, 5000);
  const rows = await win.evaluate(() => [...document.querySelectorAll('#lib-table tbody tr[data-id]')].map((r) => r.textContent));
  check('도착한 PDF만 라이브러리에 (원래 있던 파일은 그대로)', rows.length === 1 && rows.some((t) => /new-paper/.test(t)), rows.join(' | ').slice(0, 120));
  check('새 PDF는 "안 읽음"', rows.length === 1 && /안 읽음/.test(rows[0]));

  // ---- 바로 읽기 → 서지 창은 처음 한 번만 ----
  await win.click('.toast button.primary');
  await until(() => document.body.dataset.view === 'reader' && document.querySelectorAll('#viewer .page').length > 0);
  const firstDialog = await until(() => !!document.querySelector('#paper-dialog[open]'), 15000);
  check('처음 열 때 서지 창이 뜸', firstDialog);
  if (firstDialog) await win.keyboard.press('Escape'); // 아무것도 고르지 않고 닫아도
  await win.waitForTimeout(500);
  // 3쪽까지 읽고 라이브러리로
  await win.evaluate(() => { const v = document.getElementById('viewer'); v.scrollTop = v.querySelector('.page[data-page="3"]').offsetTop + 20; });
  await win.waitForTimeout(2000);
  await win.click('[data-cmd=home]');
  await until(() => document.body.dataset.view === 'home');
  await win.waitForTimeout(800);
  const row = await win.evaluate(() => document.querySelector('#lib-table tbody tr[data-id]').textContent);
  check('읽기 상태 "읽는 중" + 읽은 쪽 3/6', /읽는 중/.test(row) && /3\/6쪽/.test(row), row.replace(/\s+/g, ' ').slice(0, 100));

  // ---- 다시 열면 읽던 쪽으로, 서지 창은 안 뜸 ----
  // 고를 때 버튼이 나타나도 목록이 밀리면 안 된다 (밀리면 더블클릭의 두 번째 클릭이 빗나가 논문이 안 열린다)
  const rowTop = () => win.evaluate(() => document.querySelector('#lib-table tbody tr[data-id]').getBoundingClientRect().top);
  const topBefore = await rowTop();
  await win.click('#lib-table tbody tr[data-id] td.title');
  const topAfter = await rowTop();
  check('논문을 골라도 목록이 움직이지 않음', topBefore === topAfter && (await win.isVisible('#lib-delete')), `${topBefore} → ${topAfter}`);
  await win.screenshot({ path: path.join(path.dirname(dataDir), 'selected.png') });
  await win.click('#lib-tree [data-node=all]'); // 선택을 풀고
  await win.waitForTimeout(600);
  await win.dblclick('#lib-table tbody tr[data-id] td.title');
  await until(() => document.body.dataset.view === 'reader' && document.querySelectorAll('#viewer .page').length > 0);
  await win.waitForTimeout(2500);
  const resumed = await win.evaluate(() => ({ page: document.getElementById('page-input').value, toast: [...document.querySelectorAll('.toast')].some((t) => /지난번에 읽던 3쪽/.test(t.textContent)), dlg: !!document.querySelector('#paper-dialog[open]') }));
  check('다시 열면 읽던 3쪽으로 (알림과 함께)', resumed.page === '3' && resumed.toast, JSON.stringify(resumed));
  check('두 번째로 열 때는 서지 창이 안 뜸', !resumed.dlg);

  // ---- 상태 바꾸기 ----
  await win.click('[data-cmd=home]');
  await until(() => document.body.dataset.view === 'home');
  await win.waitForTimeout(600);
  await win.click('#lib-table tbody tr[data-id] [data-status]'); // 읽는 중 → 다 읽음
  await win.waitForTimeout(600);
  check('상태 표시를 눌러 "다 읽음"으로', /다 읽음/.test(await win.textContent('#lib-table tbody tr[data-id] .status-cell')));

  // ---- 앱 안 확인 창 (윈도우 기본 창 대신) ----
  let nativeDialog = false;
  win.on('dialog', (d) => {
    nativeDialog = true;
    void d.dismiss();
  });
  const c = await win.evaluate(async () => (await window.api.createCollection('지울 컬렉션', null)).id);
  // 방금 만든 컬렉션이 왼쪽 목록에 보이게 화면을 다시 읽는다
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.reload());
  await win.waitForSelector('#lib-tree .node[data-coll]', { timeout: 15000 });
  await win.click(`#lib-tree [data-node="${c}"]`);
  await win.click('[data-lib=delete]');
  const shown = await until(() => !!document.querySelector('#app-dialog[open]'), 5000);
  check('삭제 확인은 앱 안 창으로 (기본 창 아님)', shown && !nativeDialog);
  if (shown) await win.click('#app-dialog button[value=ok]');
  // 삭제·목록 새로고침이 끝날 때까지 기다린다 (정해진 시간만 기다리면 느릴 때 실패)
  const gone = await until(() => !document.querySelector('#lib-tree [data-coll]'), 5000);
  check('확인을 누르면 컬렉션 삭제', gone);

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
