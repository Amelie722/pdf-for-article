// 켜 둔 앱이 쓰는 dist가 빌드 때문에 비지 않는지, 논문이 열리지 않으면 이유를 알리는지.
// 앱은 작업 폴더에 따로 빌드한 것을 쓴다 (프로젝트의 dist는 건드리지 않는다). 창은 화면 밖·투명·포커스 없음.
// 실행: node tests/e2e/open-failure-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>
const { _electron: electron } = require('playwright-core');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2).map((p) => path.resolve(p));
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, ok ? '' : d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const appDir = path.join(work, 'app');
const dist = path.join(appDir, 'dist');
const home = path.join(work, 'home');
const data = path.join(home, 'PaperReader-dev');
fs.mkdirSync(appDir, { recursive: true });
fs.copyFileSync(path.join(project, 'package.json'), path.join(appDir, 'package.json'));
const pdf = path.join(work, 'paper.pdf');
fs.copyFileSync(path.join(fixtures, 'nature14539.pdf'), pdf);

const build = () =>
  new Promise((resolve) => {
    let err = '';
    const c = spawn(process.execPath, [path.join(project, 'build/build.mjs')], { env: { ...process.env, PAPER_READER_DIST: dist }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    c.stderr.on('data', (d) => (err += d));
    c.on('exit', (code) => resolve({ code, err }));
  });
const env = { ...process.env, PAPER_READER_DATA_DIR: data, PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const start = async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [appDir], env });
  const win = await app.firstWindow();
  const vis = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    return { opacity: w.getOpacity(), focusable: w.isFocusable() };
  });
  if (vis.opacity !== 0 || vis.focusable) {
    check('시험 창이 화면에 안 보이고 포커스를 받지 않음', false, JSON.stringify(vis));
    await app.close();
    process.exit(1);
  }
  await win.waitForSelector('#lib-table', { state: 'attached' });
  return { app, win };
};
const until = async (fn, tries = 80) => {
  for (let i = 0; i < tries; i++) {
    if (await fn()) return true;
    await sleep(100);
  }
  return false;
};

(async () => {
  const { isAppRunning, isComplete } = await import(pathToFileURL(path.join(project, 'build/publish.mjs')));
  const first = await build();
  check('빌드: 필요한 파일이 모두 있음', first.code === 0 && isComplete(dist), first.err);

  // 빌드 두 개를 겹쳐 돌리는 동안 쉬지 않고 본다. 파일을 바꿔 두어 모두 새로 넣게 한다
  const must = ['main/main.js', 'main/render-worker.js', 'renderer/app.js', 'renderer/index.html', 'renderer/pdf.worker.min.mjs'].map((f) => path.join(dist, f));
  must.forEach((f) => fs.appendFileSync(f, '\n'));
  const stale = path.join(dist, 'renderer/stale.js');
  fs.writeFileSync(stale, '');
  let going = true;
  let looks = 0;
  const gone = new Set();
  const both = Promise.all([build(), build()]).finally(() => (going = false));
  while (going) {
    for (const f of must) if (!fs.existsSync(f)) gone.add(path.basename(f));
    looks++;
    await new Promise((r) => setImmediate(r));
  }
  const done = await both;
  check('빌드 두 개가 겹쳐도 둘 다 끝남', done.every((r) => r.code === 0), done.map((r) => r.err).join('\n'));
  check('그동안 앱이 쓰는 파일이 한 번도 없어지지 않음', looks > 100 && !gone.size, `${looks}번 봄, 없어진 것: ${[...gone].join(', ')}`);
  check('끝나면 모두 새 빌드 (예전 파일·임시 파일은 없음)', !fs.existsSync(stale) && !fs.readdirSync(dist, { recursive: true }).some((f) => String(f).endsWith('.tmp')) && !fs.readFileSync(must[4], 'utf8').endsWith('\n\n'));

  check('앱이 꺼져 있으면 꺼짐으로 봄', !isAppRunning(home));
  let { app, win } = await start();
  check('앱이 켜져 있으면 켜짐으로 봄', isAppRunning(home));
  const id = await win.evaluate(async (p) => {
    const { doc } = await window.api.openPath(p);
    await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title: 'Deep learning', authors: [{ family: 'Kim', given: 'A' }], year: 2024 });
    return doc.id;
  }, pdf);
  const row = `#lib-table tr[data-id="${id}"] td.title`;
  const view = () => win.evaluate(() => document.body.dataset.view);
  await win.reload();
  await win.waitForSelector(row);
  await win.dblclick(row);
  check('더블클릭하면 논문이 열림', await until(async () => (await view()) === 'reader'));
  await app.close();
  check('앱을 끄면 다시 꺼짐으로 봄', await until(() => !isAppRunning(home)));

  // 여는 데 필요한 파일이 없을 때: 아무 반응 없이 끝나지 않고 이유를 알린다
  fs.renameSync(must[4], `${must[4]}.off`);
  ({ app, win } = await start());
  await win.waitForSelector(row);
  await win.dblclick(row);
  const dialog = () => win.evaluate(() => [...document.querySelectorAll('dialog[open]')].map((d) => d.innerText).join('\n'));
  await until(async () => /열 수 없습니다/.test(await dialog()));
  const text = await dialog();
  check('열리지 않으면 이유를 알림', /PDF를 열 수 없습니다/.test(text) && /이유: \S/.test(text) && text.includes('paper.pdf'), text);
  check('파일이 제자리에 있으면 "파일을 찾을 수 없습니다"라고 하지 않음', !!text && !/찾을 수 없습니다/.test(text), text);
  await app.close();

  console.log(`\n${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
