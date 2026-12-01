// 방금 만든 컬렉션을 어디서나 바로 찾아 쓸 수 있는지: 우클릭 "컬렉션에 추가"(창 밖으로 잘리지 않음), 여러 개 선택, 카드,
// 하위 컬렉션, 서지 창의 컬렉션 버튼, 왼쪽 목록, 이름 변경·삭제 뒤, 글자 크기를 바꿨을 때.
// 목록에 들어 있는지만이 아니라, 그 자리에서 정말 보이고 누를 수 있는지(elementFromPoint)를 본다.
// 창은 화면 밖·투명·포커스 없음(먼저 확인).
// 실행: node tests/e2e/collection-menu-test.js <프로젝트> <작업 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { _electron: electron } = require('playwright-core');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const [project, work] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(!!ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
fs.mkdirSync(docs, { recursive: true });

(async () => {
  const files = [];
  for (let i = 1; i <= 14; i++) {
    const d = await PDFDocument.create();
    const font = await d.embedFont(StandardFonts.Helvetica);
    d.addPage([400, 300]).drawText(`Shopping memo ${i}`, { x: 40, y: 200, size: 14, font });
    files.push(path.join(docs, `memo${String(i).padStart(2, '0')}.pdf`));
    fs.writeFileSync(files[i - 1], await d.save());
  }
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: path.join(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_FAKE_TRANSLATE: '1' },
  });
  const win = await app.firstWindow();
  win.setDefaultTimeout(10000);
  win.on('pageerror', (e) => check('화면 오류 없음', false, e.message));
  const isHidden = async () => {
    const vis = await app.evaluate(({ BrowserWindow, screen }) => {
      const w = BrowserWindow.getAllWindows()[0];
      const b = w.getBounds();
      const onScreen = screen.getAllDisplays().some(({ bounds: x }) => b.x < x.x + x.width && b.x + b.width > x.x && b.y < x.y + x.height && b.y + b.height > x.y);
      return { onScreen, opacity: w.getOpacity(), focused: w.isFocused(), focusable: w.isFocusable() };
    });
    return !vis.onScreen && vis.opacity === 0 && !vis.focused && !vis.focusable;
  };
  let hidden = await isHidden();
  if (hidden) {
    await win.waitForSelector('#lib-table', { state: 'attached' });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1240, 680));
    hidden = await isHidden(); // 크기를 바꾼 뒤에도 화면 밖인지
  }
  check('시험 창이 화면에 안 보이고 포커스를 받지 않음', hidden);
  if (!hidden) {
    await app.close();
    process.exit(1);
  }
  const until = async (fn, arg, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await win.waitForTimeout(80)) if (await win.evaluate(fn, arg)) return true;
    return false;
  };
  const home = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'home'));
  const ids = await win.evaluate(async (list) => {
    const out = [];
    for (const p of list) {
      const { doc } = await window.api.openPath(p);
      await window.api.updatePaper(doc.id, { isPaper: false, promptState: 'done' });
      out.push(doc.id);
    }
    for (let i = 1; i <= 9; i++) await window.api.createCollection(`컬렉션 ${i}`, null);
    return out;
  }, files);
  await home();
  await win.evaluate(() => document.querySelector('[data-view-mode=list]').click());
  await until(() => document.querySelectorAll('#lib-table tr[data-id]').length === 14 && document.querySelectorAll('#lib-tree [data-coll]').length === 9);

  const all = () => win.click('#lib-tree [data-node=all]');
  const inTree = (name) =>
    win.evaluate((n) => {
      const el = [...document.querySelectorAll('#lib-tree [data-coll]')].find((x) => x.querySelector('.name').textContent.endsWith(n));
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + 40, r.top + r.height / 2);
      return !!hit && el.contains(hit);
    }, name);
  /** 왼쪽 [+ 새 컬렉션] */
  const create = async (name) => {
    await win.click('[data-lib=new]');
    await win.fill('#text-dialog input', name);
    await win.click('#text-dialog button[value=save]');
    await until((n) => [...document.querySelectorAll('#lib-tree .name')].some((x) => x.textContent.endsWith(n)), name);
    await win.waitForTimeout(300);
  };
  /** 화면에 보이는 항목 중 가장 아래(또는 위) 것을 우클릭하고 "컬렉션에 추가"를 편다 */
  const openMenu = async ({ where = 'bottom', list = '#lib-table tr[data-id]', right = false } = {}) => {
    const at = await win.evaluate(
      ({ where, list, right }) => {
        const seen = [...document.querySelectorAll(list)].map((r) => r.getBoundingClientRect()).filter((r) => r.top > 0 && r.top + 24 < innerHeight);
        const r = where === 'bottom' ? seen[seen.length - 1] : seen[0];
        return [right ? r.right - 160 : r.left + Math.min(340, r.width * 0.6), r.top + 14];
      },
      { where, list, right },
    );
    await win.mouse.click(at[0], at[1], { button: 'right' });
    await win.waitForSelector('#ctx-menu:not([hidden])');
    await win.hover('#ctx-menu .has-sub', { position: { x: 20, y: 12 } });
    await win.waitForTimeout(150);
    return at;
  };
  /** 하위 메뉴가 창 안에 있고, 스크롤하면 모든 항목을 누를 수 있는지. 못 누르는 항목의 이름을 돌려준다 */
  const reach = () =>
    win.evaluate(() => {
      const sub = document.querySelector('#ctx-menu .submenu');
      const r = sub.getBoundingClientRect();
      const menu = document.getElementById('ctx-menu').getBoundingClientRect();
      const bad = [...sub.querySelectorAll('li:not(.sep)')].filter((li) => {
        li.scrollIntoView({ block: 'nearest' });
        const b = li.getBoundingClientRect();
        const hit = document.elementFromPoint(b.left + Math.min(40, b.width / 2), b.top + b.height / 2);
        return !hit || !li.contains(hit);
      });
      const inside = (x) => x.top >= 0 && x.left >= 0 && x.bottom <= innerHeight + 0.5 && x.right <= innerWidth + 0.5;
      sub.scrollTop = 0;
      return { inside: inside(r) && inside(menu), box: [r.left, r.top, r.right, r.bottom].map(Math.round), menu: [menu.left, menu.top].map(Math.round), win: [innerWidth, innerHeight], bad: bad.map((li) => li.textContent.replace(/\s+/g, ' ').trim()) };
    });
  const menuOk = (m) => m.inside && !m.bad.length;
  const members = (id) => win.evaluate(async (x) => {
    const [lib, colls] = await Promise.all([window.api.listLibrary(), window.api.listCollections()]);
    const names = new Map(colls.map((c) => [c.id, c.name]));
    return lib.find((i) => i.doc.id === x).collectionIds.map((c) => names.get(c));
  }, id);
  const selected = () => win.evaluate(() => [...document.querySelectorAll('#lib-table tr.selected')].map((r) => r.dataset.id));
  const esc = () => win.keyboard.press('Escape');

  // ---- 1. 우클릭 → 컬렉션에 추가 ----
  await create('방금 만든 것');
  check('왼쪽 목록에 바로 보임', await inTree('방금 만든 것'));
  await all();
  for (const where of ['top', 'bottom']) {
    await openMenu({ where });
    const m = await reach();
    check(`우클릭 메뉴(${where === 'top' ? '위쪽' : '아래쪽'} 논문): 새 컬렉션까지 모두 창 안에서 누를 수 있음`, menuOk(m), JSON.stringify(m));
    if (where === 'bottom') await win.screenshot({ path: path.join(work, 'menu.png') });
    await esc();
  }
  await openMenu();
  const [target] = await selected();
  await win.locator('#ctx-menu [data-menu=toggle]', { hasText: '방금 만든 것' }).click({ timeout: 4000 }).catch(() => undefined);
  check('방금 만든 컬렉션을 눌러 넣을 수 있음', await until(async ([id]) => (await window.api.listLibrary()).find((i) => i.doc.id === id).collectionIds.length === 1, [target]) && (await members(target)).includes('방금 만든 것'), String(await members(target)));
  await esc();
  await openMenu({ right: true });
  let m = await reach();
  check('창 오른쪽 끝에서 열어도 창 안에 보임', menuOk(m), JSON.stringify(m));
  await esc();

  // 여러 개 선택
  await win.click(`#lib-table tr[data-id="${ids[13]}"] .title`);
  await win.click(`#lib-table tr[data-id="${ids[12]}"] .title`, { modifiers: ['Control'] });
  const two = await selected();
  await win.click(`#lib-table tr[data-id="${ids[12]}"] .title`, { button: 'right' });
  await win.hover('#ctx-menu .has-sub', { position: { x: 20, y: 12 } });
  await win.locator('#ctx-menu [data-menu=toggle]', { hasText: '방금 만든 것' }).click({ timeout: 4000 }).catch(() => undefined);
  await win.waitForTimeout(600);
  check('여러 논문을 골라도 넣을 수 있음', two.length === 2 && (await members(two[0])).includes('방금 만든 것') && (await members(two[1])).includes('방금 만든 것'));
  await esc();

  // 카드
  await win.click('[data-view-mode=cards]');
  await openMenu({ list: '#lib-cards [data-id]' });
  m = await reach();
  check('카드에서도 모두 누를 수 있음', menuOk(m), JSON.stringify(m));
  await esc();
  await win.click('[data-view-mode=list]');

  // ---- 2. 컬렉션이 아주 많을 때, 하위 컬렉션, 긴 이름 ----
  const parent = await win.evaluate(async () => (await window.api.listCollections()).find((c) => c.name === '컬렉션 3').id);
  await win.click(`#lib-tree [data-node="${parent}"]`, { button: 'right' });
  await win.click('#ctx-menu [data-cm=sub]');
  await win.fill('#text-dialog input', '하위로 만든 것');
  await win.click('#text-dialog button[value=save]');
  await until(() => [...document.querySelectorAll('#lib-tree .name')].some((x) => x.textContent.endsWith('하위로 만든 것')));
  check('하위 컬렉션도 왼쪽 목록에 바로 보임', await inTree('하위로 만든 것'));
  await win.evaluate(async () => {
    for (let i = 10; i <= 35; i++) await window.api.createCollection(`컬렉션 ${i}`, null);
    await window.api.createCollection('아주 긴 이름의 컬렉션 — 생성형 인공지능을 활용한 초등 교실 수업의 설계와 효과에 대한 선행연구 모음', null);
  });
  await create('맨 끝 것');
  check('컬렉션이 많아도 방금 만든 것이 왼쪽 목록에서 보이게 스크롤됨', await inTree('맨 끝 것'));
  await all();
  await openMenu();
  m = await reach();
  check('컬렉션 39개·긴 이름: 창 안에서 스크롤해 모두 누를 수 있음 (하위 컬렉션 포함)', menuOk(m), JSON.stringify({ ...m, bad: m.bad.slice(0, 3) }));
  await win.locator('#ctx-menu [data-menu=toggle]', { hasText: '맨 끝 것' }).click({ timeout: 4000 }).catch(() => undefined);
  await win.waitForTimeout(700);
  const kept = await win.evaluate(() => {
    const li = [...document.querySelectorAll('#ctx-menu [data-menu=toggle]')].find((x) => x.textContent.includes('맨 끝 것'));
    const sub = li?.closest('.submenu').getBoundingClientRect();
    const r = li?.getBoundingClientRect();
    return { on: li?.dataset.in, seen: !!r && r.top >= sub.top - 1 && r.bottom <= sub.bottom + 1 };
  });
  check('아래쪽 컬렉션을 누른 뒤에도 메뉴가 그 자리에 머묾', kept.on === '1' && kept.seen, JSON.stringify(kept));
  await esc();

  // ---- 3. 이름 변경·삭제 ----
  const last = await win.evaluate(async () => (await window.api.listCollections()).find((c) => c.name === '맨 끝 것').id);
  await win.locator(`#lib-tree [data-node="${last}"]`).scrollIntoViewIfNeeded();
  await win.click(`#lib-tree [data-node="${last}"]`, { button: 'right' });
  await win.click('#ctx-menu [data-cm=rename]');
  await win.fill('#text-dialog input', '바꾼 이름');
  await win.click('#text-dialog button[value=save]');
  await until(() => [...document.querySelectorAll('#lib-tree .name')].some((x) => x.textContent.endsWith('바꾼 이름')));
  await win.evaluate(async () => {
    const c = (await window.api.listCollections()).find((x) => x.name === '컬렉션 35');
    document.querySelector(`#lib-tree [data-node="${c.id}"]`).click();
  });
  await win.click('[data-lib=delete]');
  await win.click('#app-dialog button[value=ok]');
  await until(() => ![...document.querySelectorAll('#lib-tree .name')].some((x) => x.textContent.endsWith('컬렉션 35')));
  await all();
  await openMenu();
  const names = await win.evaluate(() => [...document.querySelectorAll('#ctx-menu [data-menu=toggle]')].map((x) => x.textContent.replace(/[☐☑▣]/g, '').trim()));
  check('이름을 바꾸거나 지우면 메뉴에도 바로 반영', names.includes('바꾼 이름') && !names.includes('맨 끝 것') && !names.includes('컬렉션 35'));
  await esc();

  // ---- 4. 글자 크기 ----
  for (const size of ['large', 'small']) {
    await win.evaluate((s) => (document.documentElement.dataset.textSize = s), size);
    await win.waitForTimeout(300);
    const at = await openMenu({ where: 'top' });
    m = await reach();
    check(`글자 ${size === 'large' ? '크게' : '작게'}: 누른 자리에 뜨고 모두 누를 수 있음`, menuOk(m) && Math.abs(m.menu[0] - at[0]) < 3, JSON.stringify({ at, ...m, bad: m.bad.slice(0, 3) }));
    await esc();
    await openMenu();
    m = await reach();
    check(`글자 ${size === 'large' ? '크게' : '작게'}: 아래쪽 논문에서도 모두 누를 수 있음`, menuOk(m), JSON.stringify({ ...m, bad: m.bad.slice(0, 3) }));
    await esc();
  }
  await win.evaluate(() => (document.documentElement.dataset.textSize = 'normal'));

  // ---- 5. 서지 창 ----
  const chipSeen = (name) =>
    win.evaluate((n) => {
      const el = [...document.querySelectorAll('.pd-coll-chips [data-cid]')].find((x) => x.textContent.includes(n));
      if (!el) return 'none';
      const [r, b] = [el.getBoundingClientRect(), el.parentElement.getBoundingClientRect()];
      return r.top >= b.top - 1 && r.bottom <= b.bottom + 1 ? 'seen' : 'below';
    }, name);
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), files[0]);
  await until(() => document.getElementById('doc-title').textContent === 'memo01.pdf');
  const biblio = async () => {
    await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'paper-info' })));
    await win.waitForSelector('#paper-dialog[open]');
  };
  await biblio();
  check('라이브러리에서 만든 컬렉션이 서지 창에도 있음', (await chipSeen('방금 만든 것')) !== 'none' && (await chipSeen('바꾼 이름')) !== 'none' && (await chipSeen('컬렉션 35')) === 'none');
  await win.fill('#paper-dialog [name=newColl]', '서지 창에서 만든 것');
  await win.click('#paper-dialog [data-act=new-coll]');
  await until(() => [...document.querySelectorAll('.pd-coll-chips [data-cid]')].some((x) => x.textContent.includes('서지 창에서 만든 것')));
  await win.waitForTimeout(300);
  check('서지 창에서 만든 컬렉션이 바로 보임 (스크롤 아래에 숨지 않음)', (await chipSeen('서지 창에서 만든 것')) === 'seen', await chipSeen('서지 창에서 만든 것'));
  await win.screenshot({ path: path.join(work, 'biblio.png') });
  await home();
  await until(() => document.body.dataset.view === 'home');
  check('라이브러리로 가면 서지 창이 닫힘 (예전 목록을 든 채 남지 않음)', await until(() => !document.getElementById('paper-dialog').open));
  await all();
  await openMenu();
  m = await reach();
  const has = await win.evaluate(() => [...document.querySelectorAll('#ctx-menu [data-menu=toggle]')].some((x) => x.textContent.includes('서지 창에서 만든 것')));
  check('서지 창에서 만든 컬렉션도 우클릭 메뉴에서 누를 수 있음', has && menuOk(m), JSON.stringify({ ...m, bad: m.bad.slice(0, 3) }));
  await esc();

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
