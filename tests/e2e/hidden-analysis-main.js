// hidden-analysis-test.js가 Electron으로 실행하는 부분: 실제 앱(main.js)을 그대로 켠 뒤 창을 숨기고 번역을 맡긴다.
// Playwright로 켜면 창이 늘 활성 상태로 흉내 내져 그리기 신호가 멈추지 않으므로, Playwright 없이 시험한다.
const { app, BrowserWindow, screen } = require('electron');
const path = require('path');
const [appDir, pdf] = process.argv.slice(-2);
const say = (n, ok, d = '') => console.log('CHECK', JSON.stringify([n, !!ok, String(d)]));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('unhandledRejection', (e) => {
  console.log('오류', e);
  app.exit(1);
});

require(path.join(appDir, 'dist/main/main.js'));

app.whenReady().then(async () => {
  let win;
  for (let k = 0; k < 100 && !(win = BrowserWindow.getAllWindows()[0]); k++) await wait(100);
  const onScreen = () => {
    const b = win.getBounds();
    return screen.getAllDisplays().some(({ bounds: s }) => b.x < s.x + s.width && b.x + b.width > s.x && b.y < s.y + s.height && b.y + b.height > s.y);
  };
  const run = (code) => win.webContents.executeJavaScript(code);
  for (let k = 0; k < 100 && win.webContents.isLoading(); k++) await wait(100);
  await wait(1000);
  const hidden = !onScreen() && win.getOpacity() === 0 && !win.isFocused() && !win.isFocusable();
  say('시험 창이 화면에 안 보이고 포커스를 받지 않음', hidden);
  if (!hidden) return app.exit(1);

  const id = await run(`window.api.openPath(${JSON.stringify(pdf)}).then((r) => r.doc.id)`);
  const info = () => run(`window.api.translationInfo(${JSON.stringify(id)})`);
  const past = async (ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(150)) if (['glossary', 'translating', 'rendering', 'done'].includes((await info()).status)) return true;
    return false;
  };
  const wc = win.webContents;
  const real = wc.setBackgroundThrottling.bind(wc);
  real(true); // 실제 앱의 기본값
  win.hide();
  await wait(700);
  const frames = await run('new Promise((done) => { let n = 0, on = true; const f = () => { if (on) { n++; requestAnimationFrame(f); } }; requestAnimationFrame(f); setTimeout(() => { on = false; done([document.visibilityState, n]); }, 2000); })');
  say('숨긴 창에서는 그리기 신호가 멈춤 (시험 조건)', frames[1] === 0 && !win.isVisible(), `신호 ${frames[1]}번`);

  // 견주기: 절약 기능을 끄지 못하게 하면 분석이 멈춰야 이 시험이 뜻이 있다
  wc.setBackgroundThrottling = () => undefined;
  await run(`window.api.queueTranslation([${JSON.stringify(id)}], {})`);
  const without = await past(9000);
  const stuck = await info();
  say('고치기 전처럼 하면 분석이 멈춰 있음 (견주기)', !without && stuck.live?.stage === 'extract', `${stuck.status}, ${stuck.live?.sentDone}/${stuck.live?.sentTotal}쪽`);
  await run(`window.api.cancelTranslation(${JSON.stringify(id)})`);
  const stopped = await info();
  say('멈춰 있던 분석도 [멈추기]로 끝낼 수 있음', !stopped.job && stopped.status === 'none', stopped.status);

  wc.setBackgroundThrottling = real;
  const t0 = Date.now();
  await run(`window.api.queueTranslation([${JSON.stringify(id)}], {})`);
  say('창을 숨긴 채로도 분석이 끝나고 번역으로 넘어감', await past(30000), `${Date.now() - t0}ms`);
  say('창은 그동안 계속 숨어 있었음', !win.isVisible());
  say('분석이 끝나면 절약 기능을 다시 켬', wc.getBackgroundThrottling() === true);
  let done = false;
  for (const end = Date.now() + 60000; Date.now() < end && !done; await wait(200)) done = (await info()).status === 'done';
  say('번역본까지 끝남', done, (await info()).status);
  app.exit(0);
});
