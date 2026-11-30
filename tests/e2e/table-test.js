// 표 번역: 표를 칸 단위로 나눠 번역하는지 (가짜 번역)
// 예전 문제: 표의 줄을 문단처럼 묶어 여러 칸이 한 덩어리로 번역·그려지고, 덩어리끼리 겹쳐 글자가 잘리거나
//   숫자 칸·표 선이 지워졌다. 숫자와 섞인 칸("Con. 42 3.69 .78")은 통째로 '수식'으로 보고 건너뛰었다.
const { _electron: electron } = require('playwright-core');
const path = require('path');
const fs = require('fs');
const [project, dataDir, pdfPath] = process.argv.slice(2);
const initSqlJs = require(path.join(project, 'node_modules/sql.js'));
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
(async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [process.env.PAPER_READER_APP_DIR || project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir, PAPER_READER_FAKE_TRANSLATE: '1', PAPER_READER_FAKE_DROP: '1' } });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await win.waitForSelector('#lib-table', { state: 'attached' });
  const until = async (fn, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await win.evaluate(fn)) return true; await win.waitForTimeout(200); } return false; };
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  await until(() => document.body.dataset.view === 'reader');
  await win.waitForTimeout(1500);
  if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');
  await win.click('#btn-translate');
  await win.check('#translate-dialog [name=reviewFirst]'); // 용어집을 확인하는 흐름
  await win.click('#translate-dialog [data-act=prepare]');
  await until(() => !!document.querySelector('#translate-dialog [name=glossary]'));
  await win.click('#translate-dialog [data-act=start]');
  await until(() => /✓/.test(document.getElementById('btn-translate').textContent), 120000);
  await win.waitForTimeout(800);
  await app.close();

  // 저장된 추출 결과(블록)로 확인
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(path.join(dataDir, 'library.sqlite')));
  const pages = JSON.parse(db.exec('SELECT pages FROM translations')[0].values[0][0]);
  const blocks = pages[0].blocks.map((b) => ({ ...b, text: b.sentences.map((s) => s.text).join(' ') }));
  const find = (re) => blocks.filter((b) => re.test(b.text));
  const one = (s) => blocks.find((b) => b.text === s);
  console.log(blocks.map((b) => `  ${b.skip ?? (b.cell ? '칸' : '문단')} | ${b.text.slice(0, 60)}`).join('\n'));

  check('표 칸이 따로: "Abstraction", "Con.", "Exp."', !!one('Abstraction') && !!one('Con.') && !!one('Exp.') && !one('Abstraction')?.skip && one('Con.')?.cell);
  check('숫자 칸은 번역하지 않고 그대로', ['3.69', '42', '.78'].every((s) => one(s)?.skip), ['3.69', '42', '.78'].map((s) => one(s)?.skip).join(','));
  check('통계 기호 칸(M, SD, N)은 그대로', ['M', 'SD', 'N'].every((s) => one(s)?.skip));
  const wrapped = find(/investigate cases of the use of digital tools/);
  check('칸 안 줄바꿈은 한 칸으로 합침', wrapped.length === 1 && !/Convergence|Science/.test(wrapped[0].text) && /significance in scientific inquiry/.test(wrapped[0].text), wrapped[0]?.text);
  check('다음 행은 새 칸 (대문자로 시작)', find(/^Through engineering design projects/).length === 1 && !find(/inquiry\. Through/).length);
  // 띄어쓰기로만 칸을 나눈 표: 행끼리 한 덩어리로 섞이지 않아야 한다
  const mixed = blocks.filter((b) => /Abstraction/.test(b.text) && /Decomposition|Evaluation/.test(b.text));
  check('띄어쓰기로 칸을 나눈 표도 행이 섞이지 않음', !mixed.length && find(/Decomposition/).length >= 1, mixed.map((b) => b.text).join(' / '));
  const prose = find(/^Computational thinking is widely regarded/);
  check('표 앞 문단은 한 덩어리 그대로', prose.length === 1 && /before the program was conducted\.$/.test(prose[0].text) && !prose[0].cell);
  check('표 뒤 문단도 한 덩어리', find(/^In the pre-test, the control group/).length === 1 && /comparable\.$/.test(find(/^In the pre-test/)[0].text));
  // 핵심 성질: 번역해서 그릴 덩어리끼리 겹치지 않는다 (겹치면 서로 덮어 글자가 잘림)
  const drawn = blocks.filter((b) => !b.skip);
  const overlaps = [];
  for (let a = 0; a < drawn.length; a++)
    for (let b = a + 1; b < drawn.length; b++) {
      const A = drawn[a];
      const B = drawn[b];
      const w = Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0);
      const h = Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0);
      if (w > 1 && h > 1.5) overlaps.push(`${A.text.slice(0, 20)} ↔ ${B.text.slice(0, 20)}`);
    }
  // 가짜 번역이 짧은 칸을 일부러 한 번 빼고 답해도, 빠진 문장을 다시 요청해 모두 채운다
  const res1 = JSON.parse(db.exec('SELECT result FROM translation_pages WHERE page = 1')[0].values[0][0]);
  const missing1 = blocks.filter((b) => !b.skip).flatMap((b) => b.sentences).filter((s) => !res1[s.id]);
  check('답에서 빠진 칸도 다시 요청해 모두 번역', !missing1.length, missing1.map((s) => s.text).join(', '));
  check('번역해서 그릴 덩어리끼리 겹치지 않음', !overlaps.length, overlaps.slice(0, 3).join(' | '));

  // ---- 예전 방식으로 번역한 논문을 새 방식으로 다시 번역: 이미 번역한 문장은 다시 쓰고, 새 문장만 번역 ----
  // 예전 판(추출 1판)이라고 표시하고, 표 앞 문단 문장의 번역을 표시용 글로 바꿔 둔다 (다시 쓰면 이 글이 남는다)
  const row = db.exec('SELECT options FROM translations')[0].values[0];
  const opts = JSON.parse(row[0]);
  db.run('UPDATE translations SET options = ?', [JSON.stringify({ ...opts, extractVersion: 1 })]);
  const proseId = find(/^Computational thinking is widely regarded/)[0].sentences[0].id;
  const pr = JSON.parse(db.exec('SELECT result FROM translation_pages WHERE page = 1')[0].values[0][0]);
  pr[proseId] = '예전 번역 문장';
  // 표 칸 번역은 지워 둔다 (예전엔 없었던 문장 → 새로 번역돼야 함)
  const absId = one('Abstraction').sentences[0].id;
  delete pr[absId];
  db.run('UPDATE translation_pages SET result = ? WHERE page = 1', [JSON.stringify(pr)]);
  fs.writeFileSync(path.join(dataDir, 'library.sqlite'), Buffer.from(db.export()));

  const app2 = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [process.env.PAPER_READER_APP_DIR || project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir, PAPER_READER_FAKE_TRANSLATE: '1' } });
  const win2 = await app2.firstWindow();
  await win2.waitForSelector('#lib-table', { state: 'attached' });
  const until2 = async (fn, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await win2.evaluate(fn)) return true; await win2.waitForTimeout(200); } return false; };
  await app2.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  await until2(() => document.body.dataset.view === 'reader' && /✓/.test(document.getElementById('btn-translate').textContent));
  await win2.waitForTimeout(1500);
  if (await win2.isVisible('#paper-dialog[open]')) await win2.click('#paper-dialog button[value=later]');
  await win2.click('#btn-translate');
  const offered = await until2(() => !!document.querySelector('#translate-dialog [data-act=upgrade]'), 10000);
  check('예전 방식 번역본이면 "표까지 다시 번역"을 권함', offered);
  if (offered) {
    await win2.click('#translate-dialog [data-act=upgrade]');
    await win2.waitForTimeout(500);
    await until2(() => /✓/.test(document.getElementById('btn-translate').textContent), 120000);
    await win2.waitForTimeout(800);
  }
  await app2.close();
  const db2 = new SQL.Database(fs.readFileSync(path.join(dataDir, 'library.sqlite')));
  const opts2 = JSON.parse(db2.exec('SELECT options FROM translations')[0].values[0][0]);
  const r2 = JSON.parse(db2.exec('SELECT result FROM translation_pages WHERE page = 1')[0].values[0][0]);
  check('이미 번역한 문장은 다시 씀 (다시 번역하지 않음)', r2[proseId] === '예전 번역 문장', r2[proseId]);
  check('새로 나뉜 표 칸은 새로 번역', /^\[번역\]/.test(r2[absId] ?? ''), r2[absId]);
  check('새 방식으로 표시되고 임시 자료는 지워짐', opts2.extractVersion >= 2 && !opts2.reuse);
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
