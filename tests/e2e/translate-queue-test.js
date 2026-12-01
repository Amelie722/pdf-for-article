// 번역이 끊기지 않는지: 한 번 누르면 다른 논문을 봐도 번역본까지(창을 숨긴 경우는 hidden-analysis-test.js), 한 편씩 차례로, 순서 바꾸기·빼기·멈추기,
// 한도·네트워크(저절로 다시)·로그인(누르면 다시), 용어집을 먼저 보기, 번역 중에 끄기 확인과 다시 켜서 이어 하기.
// 번역은 가짜, Windows 알림은 기록만. 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/translate-queue-test.js <프로젝트> <작업 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { _electron: electron } = require('playwright-core');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const [project, work] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
fs.mkdirSync(docs, { recursive: true });
const file = (n) => path.join(docs, `${n}.pdf`);
const ko = (n) => path.join(docs, `${n}(KO).pdf`);

async function makePdf(name, pages, word) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.TimesRoman);
  for (let i = 1; i <= pages; i++) {
    const p = d.addPage([595, 842]);
    for (let k = 0; k < 5; k++)
      for (let l = 0; l < 3; l++) p.drawText(`${word} study ${k + 1} on page ${i} explains how students learn with models, part ${l + 1}.`, { x: 60, y: 780 - k * 100 - l * 15, size: 11, font });
  }
  fs.writeFileSync(file(name), await d.save());
}

const launch = async () => {
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: {
      ...process.env,
      PAPER_READER_DATA_DIR: path.join(work, 'data'),
      PAPER_READER_HIDDEN_WINDOW: '1',
      PAPER_READER_FAKE_CLAUDE: '1',
      PAPER_READER_FAKE_TRANSLATE: '1',
      PAPER_READER_ASK_QUIT: '1',
      PAPER_READER_RETRY_MS: '2500',
    },
  });
  const win = await app.firstWindow();
  win.setDefaultTimeout(15000);
  win.on('pageerror', (e) => check('화면 오류 없음', false, e.message));
  const vis = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const b = w.getBounds();
    const onScreen = screen.getAllDisplays().some(({ bounds: x }) => b.x < x.x + x.width && b.x + b.width > x.x && b.y < x.y + x.height && b.y + b.height > x.y);
    return { onScreen, opacity: w.getOpacity(), focused: w.isFocused(), focusable: w.isFocusable() };
  });
  const hidden = !vis.onScreen && vis.opacity === 0 && !vis.focused && !vis.focusable;
  check('시험 창이 화면에 안 보이고 포커스를 받지 않음', hidden, JSON.stringify(vis));
  if (!hidden) {
    await app.evaluate(({ app: a }) => a.exit(1)).catch(() => undefined);
    process.exit(1);
  }
  await win.waitForSelector('#lib-table', { state: 'attached' });
  return { app, win };
};

(async () => {
  for (const [n, p, w] of [['one', 3, 'Alpha'], ['two', 3, 'Beta'], ['three', 2, 'Gamma'], ['four', 2, 'Delta'], ['five', 2, 'Epsilon'], ['six', 2, 'Zeta'], ['big', 30, 'Eta'], ['block', 3, 'Theta'], ['login', 2, 'Iota'], ['again', 6, 'Kappa'], ['last', 2, 'Lambda'], ['view', 2, 'Mu']]) await makePdf(n, p, w);

  let { app, win } = await launch();
  const until = async (fn, arg, ms = 40000) => {
    for (const end = Date.now() + ms; Date.now() < end; await win.waitForTimeout(60)) if (await win.evaluate(fn, arg)) return true;
    return false;
  };
  const send = (ch, arg) => app.evaluate(({ BrowserWindow }, [c, x]) => BrowserWindow.getAllWindows()[0].webContents.send(c, x), [ch, arg]);
  const go = async (n) => {
    await send('documents:open-path-event', file(n));
    if (!(await until((x) => document.getElementById('doc-title').textContent === x, `${n}.pdf`))) throw new Error(`열리지 않음: ${n}`);
  };
  const home = async () => {
    await send('menu:command', 'home');
    await until(() => document.body.dataset.view === 'home');
  };
  const ids = await win.evaluate(async (list) => {
    const out = {};
    for (const [k, p] of list) {
      const { doc } = await window.api.openPath(p);
      await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', title: `${k} paper`, authors: [], year: 2024, journal: 'Journal of Tests' });
      out[k] = doc.id;
    }
    window.dispatchEvent(new CustomEvent('app:command', { detail: 'markdown-run' }));
    return out;
  }, fs.readdirSync(docs).filter((f) => /^[a-z]+\.pdf$/.test(f)).map((f) => [f.replace('.pdf', ''), path.join(docs, f)]));
  const nameOf = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
  await until(async () => (await window.api.markdownPending()).length === 0);
  await win.evaluate(() => document.querySelector('[data-view-mode=list]').click());
  const info = (n) => win.evaluate((x) => window.api.translationInfo(x), ids[n]);
  const jobs = () => win.evaluate(() => window.api.translationJobs());
  const order = async () => (await jobs()).jobs.map((j) => nameOf[j.docId] + (j.running ? '*' : ''));
  const doneIs = (n, ms = 60000) => until(async (id) => (await window.api.translationInfo(id)).status === 'done', ids[n], ms);
  const noted = () => app.evaluate(() => globalThis.testNotifications.map((x) => `${x.title} | ${x.body}`));
  const doneOrder = async () => (await noted()).filter((x) => x.startsWith('번역 완료')).map((x) => x.match(/\| (\w+)\.pdf/)[1]);
  const block = (kind) => app.evaluate((_e, k) => void (globalThis.testBlock = k), kind);
  const toastIs = (re, ms = 15000) => until((r) => [...document.querySelectorAll('.toast')].some((t) => new RegExp(r).test(t.textContent)), re.source, ms);
  const tag = (n) => win.evaluate((x) => document.querySelector(`#lib-table tr[data-id="${x}"] .tr-cell`)?.textContent.trim() ?? '', ids[n]);
  const tagIs = (n, re, ms = 8000) => until(([x, r]) => new RegExp(r).test(document.querySelector(`#lib-table tr[data-id="${x}"] .tr-cell`)?.textContent.trim() ?? ''), [ids[n], re.source], ms);
  /** 번역 창에서 [번역 시작]을 한 번 누른다 */
  const start = async (n, { review = false } = {}) => {
    await go(n);
    await until(() => document.querySelector('#btn-translate .lbl').textContent === '번역본 만들기');
    await win.click('#btn-translate');
    await win.waitForSelector('#translate-dialog[open] [data-act=prepare]');
    if (review) await win.check('#translate-dialog [name=reviewFirst]');
    const text = await win.textContent('#translate-dialog .tr-body');
    const checked = await win.isChecked('#translate-dialog [name=reviewFirst]');
    await win.click('#translate-dialog [data-act=prepare]');
    return { text, checked };
  };

  // ---- 1. 한 번 누르고 다른 논문으로 ----
  const first = await start('one');
  await go('view');
  check('시작 창에서 쪽 수로 어림한 예상을 보여 주고, "용어집을 확인한 뒤 번역"은 꺼져 있음', /3쪽 · 약 \d+분/.test(first.text) && /어림/.test(first.text) && !first.checked);
  const midway = (await info('one')).status;
  check('한 번 누르고 바로 다른 논문을 열어도 번역본까지 끝남 (더 누르지 않음)', midway !== 'done' && (await doneIs('one')) && fs.existsSync(ko('one')), `${midway} → ${(await info('one')).status}`);
  check('다른 논문을 보는 동안 끝나면 앱 안 알림과 Windows 알림(기록만)', (await toastIs(/번역이 끝났어요.*one\.pdf/)) && (await doneOrder()).join() === 'one');
  check('보고 있던 논문에는 번역 기록이 생기지 않음', (await info('view')).status === 'none' && !fs.existsSync(ko('view')));

  // ---- 2. 여러 편: 한 편씩, 순서 바꾸기, 빼기 ----
  await start('two');
  await start('three');
  await start('four');
  await start('five');
  const told = await toastIs(/번역을 맡겼어요.*앞의 \d편/);
  await win.click('#btn-translate');
  await win.waitForSelector('#translate-dialog[open]');
  check('기다리는 논문의 번역 창: 앞에 몇 편인지, 뺄 수 있음', told && /앞에 3편/.test(await win.textContent('#translate-dialog .tr-body')) && (await win.isVisible('#translate-dialog [data-act=cancel]')), await win.textContent('#translate-dialog .tr-body'));
  await win.click('#translate-dialog [data-act=jobs]');
  await win.waitForSelector('#jobs-dialog[open]');
  const before = await order();
  await win.click(`#jobs-dialog [data-job=up][data-doc="${ids.five}"]`);
  await until((id) => document.querySelectorAll('#jobs-dialog .jobs-list li')[2]?.querySelector(`[data-doc="${id}"]`), ids.five);
  await win.click(`#jobs-dialog [data-job=up][data-doc="${ids.five}"]`);
  await until((id) => document.querySelectorAll('#jobs-dialog .jobs-list li')[1]?.querySelector(`[data-doc="${id}"]`), ids.five);
  await win.screenshot({ path: path.join(work, 'jobs.png') });
  await win.click(`#jobs-dialog [data-job=remove][data-doc="${ids.four}"]`);
  await until((id) => !document.querySelector(`#jobs-dialog [data-doc="${id}"]`), ids.four);
  check('맡긴 순서대로 서고, 순서를 바꾸거나 뺄 수 있음', before.join() === 'two*,three,four,five' && (await order()).join() === 'two*,five,three', `${before} → ${await order()}`);
  await win.click('#jobs-dialog button[value=close]');
  await home();
  check('라이브러리: 하는 것은 "번역 중", 나머지는 "번역 대기", 뺀 것은 "번역 안 됨"', (await tagIs('three', /^번역 대기$/)) && (await tagIs('five', /^번역 대기$/)) && (await tagIs('four', /^번역 안 됨$/)) && /번역|용어집/.test(await tag('two')), `${await tag('two')} / ${await tag('three')} / ${await tag('four')}`);
  check('위쪽 작업 표시가 라이브러리에서도 보임', await win.isVisible('#btn-jobs'), await win.textContent('#btn-jobs'));
  await win.screenshot({ path: path.join(work, 'library.png') });
  let most = 0;
  for (const end = Date.now() + 70000; Date.now() < end && (await jobs()).jobs.length; await win.waitForTimeout(120)) {
    const busy = await win.evaluate(async (list) => (await Promise.all(list.map((x) => window.api.translationInfo(x)))).filter((i) => ['glossary', 'translating', 'rendering'].includes(i.status) || i.live).length, [ids.two, ids.three, ids.five]);
    most = Math.max(most, busy);
  }
  check('한 번에 한 편만, 바꾼 순서대로 모두 끝남', most === 1 && (await doneOrder()).join() === 'one,two,five,three', `동시에 ${most}편, ${await doneOrder()}`);
  check('번역본은 각 논문에 하나씩, 뺀 논문에는 없음', ['two', 'three', 'five'].every((n) => fs.existsSync(ko(n))) && !fs.existsSync(ko('four')) && (await win.isHidden('#btn-jobs')));

  // ---- 3. 멈추기 ----
  await win.evaluate((id) => window.api.queueTranslation([id], {}), ids.big);
  await until(async (id) => (await window.api.translationInfo(id)).donePages >= 2, ids.big);
  await win.evaluate((id) => window.api.cancelTranslation(id), ids.big);
  const stopped = await info('big');
  await win.waitForTimeout(2500);
  const later = await info('big');
  check('멈추면 정말 멈추고 줄에서 빠지며, 번역한 쪽은 남음', stopped.status === 'canceled' && !stopped.job && later.donePages === stopped.donePages && later.donePages >= 2, `${stopped.donePages} → ${later.donePages}`);

  // ---- 4. 한도에 걸림 → 저절로 다시 ----
  await start('block');
  await go('view');
  await until(async (id) => (await window.api.translationInfo(id)).donePages >= 1, ids.block);
  await block('limit');
  const heldOk = await until(async () => (await window.api.translationJobs()).hold?.kind === 'limit');
  await win.evaluate((id) => window.api.queueTranslation([id], {}), ids.six);
  const held = await info('block');
  const st = await jobs();
  check('한도에 걸리면 실패가 아니라 기다림, 번역한 쪽은 그대로', heldOk && held.status === 'canceled' && held.donePages >= 1 && !!st.hold?.retryAt && (await order()).join() === 'block,six', JSON.stringify({ s: held.status, d: held.donePages, o: await order() }));
  check('위쪽 표시에 기다리는 것이 보이고, 논문이 실패했다고 알리지 않음', /기다리는 중/.test(await win.textContent('#btn-jobs')) && !(await win.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /못했어요/.test(t.textContent)))));
  await win.click('#btn-jobs');
  await win.waitForSelector('#jobs-dialog[open] .jobs-note.warn');
  check('번역 작업에 이유와 다시 시도할 시각', /한도.*저절로 다시 시도해요/.test(await win.textContent('#jobs-dialog .jobs-note')), await win.textContent('#jobs-dialog .jobs-note'));
  await win.screenshot({ path: path.join(work, 'held.png') });
  await win.click('#jobs-dialog button[value=close]');
  await win.waitForTimeout(6000); // 그동안 두 번쯤 다시 해 보고 또 막힌다
  const still = await jobs();
  const heldNotes = (await noted()).filter((x) => x.startsWith('번역이 기다리고 있어요')).length;
  check('다시 막혀도 계속 기다리고, Windows 알림은 한 번만', still.hold?.kind === 'limit' && heldNotes === 1, `${still.hold?.kind}, 알림 ${heldNotes}`);
  await block('network');
  await until(async () => (await window.api.translationJobs()).hold?.kind === 'network');
  await block('');
  check('풀리면 누르지 않아도 이어서 끝나고, 다음 논문도 끝남', (await doneIs('block')) && (await doneIs('six')) && fs.existsSync(ko('block')) && fs.existsSync(ko('six')));
  const koText = await win.evaluate(async (id) => (await window.api.openTranslation(id)).links.filter((l) => !/\[번역\]/.test(l.koText)).length, ids.block);
  check('막혔던 쪽에도 빠진 문장이 없음', koText === 0, String(koText));

  // ---- 5. 로그인이 필요함 → 눌러야 다시 ----
  await block('login');
  await start('login');
  const needs = await until(async () => (await window.api.translationJobs()).hold?.kind === 'action');
  await block('');
  await win.waitForTimeout(4000);
  const waited = (await jobs()).hold;
  await win.click('#btn-jobs');
  await win.click('#jobs-dialog [data-job=retry]');
  await win.click('#jobs-dialog button[value=close]');
  check('로그인 문제는 저절로 되풀이하지 않고, [지금 다시 시도]를 누르면 이어서 끝남', needs && waited?.kind === 'action' && waited.retryAt === null && (await doneIs('login')));

  // ---- 6. 용어집을 먼저 보기: 다음 논문을 막지 않음 ----
  await start('four', { review: true });
  await start('last');
  check('용어집을 확인하기로 한 논문은 거기서 멈추고, 다음 논문은 이어서 끝남', (await doneIs('last')) && (await info('four')).status === 'review' && !(await info('four')).job && !fs.existsSync(ko('four')), (await info('four')).status);
  await go('four');
  await win.waitForTimeout(500);
  await win.click('#btn-translate');
  await win.waitForSelector('#translate-dialog[open] .gl-table');
  await win.click('#translate-dialog [data-act=start]');
  await go('view');
  check('확인하고 시작하면 끝까지 이어짐', (await doneIs('four')) && fs.existsSync(ko('four')));

  // ---- 7. 번역 중에 끄기 → 물어봄 → 다시 켜면 이어서 ----
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await win.waitForTimeout(0).catch(() => undefined);
  const closedFree = await Promise.race([app.waitForEvent('close').then(() => true), new Promise((r) => setTimeout(() => r(false), 8000))]).catch(() => true);
  check('번역이 없으면 묻지 않고 꺼짐', closedFree);
  ({ app, win } = await launch());
  await until(() => !!document.querySelector('#lib-table tr[data-id]'));
  check('남은 번역이 없으면 이어서 하지 않음 (멈춘 논문을 저절로 시작하지 않음)', !(await jobs()).jobs.length && (await info('big')).status === 'canceled');
  await start('again');
  await start('view');
  await until(async (id) => (await window.api.translationInfo(id)).donePages >= 2, ids.again);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await win.waitForSelector('#app-dialog[open]');
  const ask = await win.textContent('#app-dialog');
  await win.screenshot({ path: path.join(work, 'quit.png') });
  await win.click('#app-dialog button[value=cancel]');
  await win.waitForTimeout(500);
  check('번역 중에 끄려고 하면 먼저 물어보고, 취소하면 계속됨', /번역 중입니다.*2편/.test(ask) && /끄면 멈춥니다/.test(ask) && (await order()).join() === 'again*,view', ask.slice(0, 80));
  const pagesBefore = (await info('again')).donePages;
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await win.waitForSelector('#app-dialog[open]');
  const gone = app.waitForEvent('close').then(() => true);
  await win.click('#app-dialog button[value=ok]').catch(() => undefined);
  check('"그래도 끄기"를 누르면 꺼짐', await Promise.race([gone, new Promise((r) => setTimeout(() => r(false), 10000))]));

  ({ app, win } = await launch());
  check('다시 켜면 이어서 한다고 알림', await toastIs(/번역 2편을 이어서 해요/));
  check('누르지 않아도 남은 논문까지 모두 끝남', (await doneIs('again')) && (await doneIs('view')) && fs.existsSync(ko('again')) && fs.existsSync(ko('view')));
  const sent = await app.evaluate(() => globalThis.testPrompts.filter((p) => p.includes('<sentences>') && p.includes('Kappa')).length);
  const glossaries = await app.evaluate(() => globalThis.testPrompts.filter((p) => p.includes('<paper_excerpt>') && p.includes('Kappa')).length);
  check('번역한 쪽과 용어집은 다시 하지 않음', sent <= 6 - pagesBefore && glossaries === 0, `끄기 전 ${pagesBefore}쪽, 다시 보낸 쪽 ${sent}, 용어집 ${glossaries}`);
  check('모두 끝나면 작업 표시가 사라짐', (await until(() => document.getElementById('btn-jobs').hidden)) && !(await jobs()).jobs.length);

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
