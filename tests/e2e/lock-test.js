// 다른 프로그램이 PDF를 열고 있을 때(Windows 파일 잠금) 이름 바꾸기:
// - 잠깐 잠긴 경우(백신 검사 등)는 기다렸다 저절로 성공
// - 계속 잠겨 있으면 알기 쉬운 안내 + [다시 시도], 서지는 이미 저장, 잠금이 풀린 뒤 [다시 시도]로 성공
// 잠금은 PowerShell이 FileShare None으로 파일을 열어 흉내 낸다. 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/lock-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>
const { _electron: electron } = require('playwright-core');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
fs.mkdirSync(docs, { recursive: true });
const pdf = path.join(docs, 'locked.pdf');
const pdf2 = path.join(docs, 'brief.pdf');
fs.copyFileSync(path.join(fixtures, 'nature14539.pdf'), pdf);
fs.copyFileSync(path.join(fixtures, 'kace.pdf'), pdf2);

/** seconds 동안 다른 프로그램처럼 파일을 잠근다 (읽기·쓰기·이름 바꾸기 모두 막음) */
const lock = (file, seconds) =>
  new Promise((resolve) => {
    const ps = spawn('powershell', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${file.replace(/'/g, "''")}','Open','Read','None'); Write-Output locked; Start-Sleep -Seconds ${seconds}; $f.Close()`]);
    ps.stdout.on('data', (d) => /locked/.test(String(d)) && resolve(ps));
  });

(async () => {
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: path.join(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1' },
  });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  const vis = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const b = w.getBounds();
    const onScreen = screen.getAllDisplays().some(({ bounds: s }) => b.x < s.x + s.width && b.x + b.width > s.x && b.y < s.y + s.height && b.y + b.height > s.y);
    return { onScreen, opacity: w.getOpacity(), focusable: w.isFocusable() };
  });
  const hidden = !vis.onScreen && vis.opacity === 0 && !vis.focusable;
  check('시험 창이 화면에 안 보이고 포커스를 받지 않음', hidden, JSON.stringify(vis));
  if (!hidden) {
    await app.close();
    process.exit(1);
  }
  await win.waitForSelector('#lib-table', { state: 'attached' });
  const until = async (fn, tries = 80) => {
    for (let k = 0; k < tries; k++) {
      if (await win.evaluate(fn)) return true;
      await win.waitForTimeout(150);
    }
    return false;
  };
  const send = (ch, arg) => app.evaluate(({ BrowserWindow }, [c, x]) => BrowserWindow.getAllWindows()[0].webContents.send(c, x), [ch, arg]);

  // 1) 잠깐(1초) 잠김: 기다렸다 저절로 성공
  const id2 = await win.evaluate((p) => window.api.openPath(p).then((x) => x.doc.id), pdf2);
  const p1 = await lock(pdf2, 1);
  const r1 = await win.evaluate((id) => window.api.renameDocument(id, 'Brief(2024)_renamed.pdf').then((d) => d.path, (e) => 'ERR ' + e.message), id2);
  p1.kill();
  check('잠깐 잠긴 파일은 기다렸다 이름 바꾸기 성공', /Brief\(2024\)_renamed\.pdf$/.test(r1), r1);

  // 2) 계속 잠김: 서지 창 [적용] → 안내 + [다시 시도]
  await send('documents:open-path-event', pdf);
  await until(() => document.body.dataset.view === 'reader');
  await win.waitForTimeout(1200);
  if (!(await win.isVisible('#paper-dialog[open]'))) await send('menu:command', 'paper-info');
  await win.waitForSelector('#paper-dialog[open]');
  await win.check('#paper-dialog [name=isPaper]');
  await win.fill('#paper-dialog [name=title]', 'Deep learning');
  await win.fill('#paper-dialog [name=authors]', 'LeCun, Yann');
  await win.fill('#paper-dialog [name=year]', '2015');
  await win.check('#paper-dialog [name=doRename]');
  await win.fill('#paper-dialog [name=fileName]', 'LeCun(2015)_Deep learning.pdf');
  if (await win.isEnabled('#paper-dialog [name=doMove]')) await win.uncheck('#paper-dialog [name=doMove]');
  const p2 = await lock(pdf, 60);
  await win.click('#paper-dialog button[value=apply]');
  await win.waitForSelector('#app-dialog[open]', { timeout: 15000 }).catch(() => {});
  const msg = (await win.textContent('#app-dialog').catch(() => '')) ?? '';
  check('계속 잠겨 있으면 알기 쉬운 안내 (다른 프로그램이 열고 있음)', /다른 프로그램/.test(msg) && /다시 시도/.test(msg) && !/EBUSY|resource busy/i.test(msg), msg.replace(/\s+/g, ' ').slice(0, 160));
  const saved = await win.evaluate(async () => (await window.api.listLibrary()).find((i) => /locked/.test(i.doc.fileName))?.paper?.title);
  check('서지 정보는 이미 저장됨', saved === 'Deep learning', saved);
  check('파일은 그대로 (이름 안 바뀜)', fs.existsSync(pdf));
  p2.kill();
  await new Promise((r) => setTimeout(r, 800));
  await win.click('#app-dialog button[value=retry]');
  const target = path.join(docs, 'LeCun(2015)_Deep learning.pdf');
  for (let k = 0; k < 40 && !fs.existsSync(target); k++) await win.waitForTimeout(200);
  check('잠금이 풀린 뒤 [다시 시도]로 이름 바꾸기 성공', fs.existsSync(target) && !fs.existsSync(pdf));

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
