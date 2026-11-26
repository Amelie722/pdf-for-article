// 중요 표시(★): 목록·카드·거르기·우클릭·읽기 화면
const { _electron: electron } = require('playwright-core');
const path = require('path');
const [project, dataDir] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
(async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir } });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await win.waitForSelector('#lib-table tbody tr[data-id]');
  await win.evaluate(() => localStorage.setItem('library.view', 'list'));
  await win.click('[data-view-mode=list]');
  const row = () => win.locator('#lib-table tbody tr', { hasText: 'Deep learning' });
  await row().locator('[data-star]').click();
  await win.waitForTimeout(500);
  check('목록에서 ★ 눌러 중요 표시', (await row().getAttribute('class')).includes('starred') && (await row().locator('.star-btn.on').count()) === 1);
  check('★ 눌러도 열리지 않음', await win.evaluate(() => document.body.dataset.view === 'home'));
  await win.check('#lib-starred-only');
  await win.waitForTimeout(300);
  check('★ 중요만 거르기', (await win.locator('#lib-table tbody tr[data-id]').count()) === 1);
  await win.uncheck('#lib-starred-only');
  await win.click('[data-view-mode=cards]');
  await win.waitForTimeout(300);
  const card = win.locator('#lib-cards .paper-card', { hasText: 'Deep learning' });
  check('카드에도 ★ 표시', (await card.getAttribute('class')).includes('starred') && (await card.locator('.star-btn.on').count()) === 1);
  // 우클릭으로 한글 논문 중요 표시
  await win.locator('#lib-cards .paper-card', { hasText: '생성형' }).click({ button: 'right' });
  await win.click('#ctx-menu [data-menu=star]');
  await win.waitForTimeout(500);
  check('우클릭 → 중요 표시', (await win.locator('#lib-cards .paper-card.starred').count()) === 2);
  await win.screenshot({ path: path.join(path.dirname(dataDir), 'star-cards.png'), timeout: 8000 }).catch(() => {});
  // 읽기 화면 버튼
  await win.click('[data-view-mode=list]');
  await row().dblclick();
  await win.waitForSelector('#star-btn.on', { timeout: 15000 });
  check('읽기 화면 ★ 버튼에 표시', true);
  await win.waitForTimeout(1500);
  if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');
  await win.click('#star-btn');
  await win.waitForTimeout(400);
  await win.click('[data-cmd=home]');
  await win.waitForTimeout(800);
  check('읽기 화면에서 끄면 목록에도 반영', (await row().locator('.star-btn.on').count()) === 0);
  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
})().catch((e) => { console.error(String(e.stack || e).slice(0, 500)); process.exit(2); });
