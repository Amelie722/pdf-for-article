// 서지 찾기: 첫 쪽에 DOI가 없고 참고문헌에만 남의 DOI가 있는 논문 (인터넷 필요: Crossref)
// - 참고문헌의 DOI를 이 논문의 DOI로 잡지 않는다
// - 제목으로 Crossref를 검색해 PDF 제목과 맞는 서지를 찾는다
// - 예전에 잘못 저장된 서지는 다시 열 때 고쳐지고 서지 창이 다시 뜬다
const { _electron: electron } = require('playwright-core');
const path = require('path');
const [project, dataDir, pdfPath] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
(async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir } });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await win.waitForSelector('#lib-table', { state: 'attached' });
  const open = () => app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), pdfPath);
  const v = (n) => win.inputValue(`#paper-dialog [name=${n}]`);

  await open();
  await win.waitForSelector('#paper-dialog[open]', { timeout: 30000 });
  const got = { title: await v('title'), authors: await v('authors'), year: await v('year'), doi: await v('doi') };
  console.log('서지', JSON.stringify(got));
  check('참고문헌의 남의 DOI를 쓰지 않음', !/artint/.test(got.doi) && !/human-level/i.test(got.title), got.doi);
  check('제목으로 찾은 서지가 PDF와 맞음', /computational thinking/i.test(got.title) && /Hong/.test(got.authors) && got.year === '2024', got.title);
  await win.click('#paper-dialog button[value=later]');
  await win.waitForTimeout(500);

  // 예전 방식으로 잘못 저장된 서지를 흉내 낸다
  await win.evaluate(async () => {
    const d = (await window.api.listLibrary())[0].doc;
    await window.api.updatePaper(d.id, { title: 'From here to human-level AI', doi: '10.1016/j.artint.2007.10.009', authors: [{ family: 'McCarthy', given: 'John' }], year: 2024, confirmed: true, promptState: 'done' });
  });
  await win.click('[data-cmd=home]');
  await win.waitForTimeout(500);
  await open();
  await win.waitForSelector('#paper-dialog[open]', { timeout: 30000 });
  const fixed = { title: await v('title'), authors: await v('authors') };
  check('잘못 저장된 서지는 다시 열면 고쳐지고 창이 다시 뜸', /computational thinking/i.test(fixed.title) && !/McCarthy/.test(fixed.authors), fixed.title);

  // ---- 컬렉션 추천 (가짜 Claude) ----
  // 컬렉션이 없으면 새 컬렉션을 제안 → 눌러서 만들고 넣기
  await win.waitForSelector('#paper-dialog .sug-chip.new', { timeout: 15000 });
  await win.click('#paper-dialog .sug-chip.new');
  await win.waitForTimeout(600);
  const pc1 = await win.textContent('#paper-dialog .pd-colls');
  check('추천: 새 컬렉션 만들어 넣기', /시험 컬렉션/.test(pc1), pc1);
  // 컬렉션이 있으면 기존 컬렉션을 추천 → 누르면 빠지고, 다시 누르면 들어감
  await win.click('#paper-dialog [data-act=suggest]');
  await win.waitForSelector('#paper-dialog .sug-chip[data-cid]', { timeout: 15000 });
  const chipOn = await win.getAttribute('#paper-dialog .sug-chip[data-cid]', 'class');
  await win.click('#paper-dialog .sug-chip[data-cid]');
  await win.waitForTimeout(500);
  const pc2 = await win.textContent('#paper-dialog .pd-colls');
  await win.click('#paper-dialog .sug-chip[data-cid]');
  await win.waitForTimeout(500);
  const pc3 = await win.textContent('#paper-dialog .pd-colls');
  check('추천: 기존 컬렉션 칩으로 빼기·넣기', /on/.test(chipOn) && /없음/.test(pc2) && /시험 컬렉션/.test(pc3), `${pc2} → ${pc3}`);
  await win.click('#paper-dialog button[value=later]');
  await win.waitForTimeout(400);

  // ---- 쪽 번호 ----
  const total = await win.textContent('#page-total');
  check('쪽 번호: 전체 쪽 표시', /\/\s*5/.test(total), total);
  await win.click('#page-input');
  await win.keyboard.type('4');
  await win.keyboard.press('Enter');
  let now = '';
  for (let k = 0; k < 15 && now !== '4'; k++) {
    await win.waitForTimeout(200);
    now = await win.inputValue('#page-input');
  }
  check('쪽 번호: 숫자 넣고 Enter로 이동', now === '4', now);

  await app.close();
  const ok = results.every(Boolean);
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
