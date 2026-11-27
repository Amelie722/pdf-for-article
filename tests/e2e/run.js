// E2E_CLAUDE=1 이면 실제 Claude 호출(구독 사용량 조금)까지 시험한다. 없으면 그 부분은 건너뛴다.
const WITH_CLAUDE = process.env.E2E_CLAUDE === '1';
const FAKE = process.env.PAPER_READER_FAKE_TRANSLATE === '1';
// 실제 앱을 띄워 2단계·질문 기능을 조작해 본다 (임시 데이터 폴더 사용).
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const project = process.argv[2];
const work = process.argv[3];
const shots = path.join(work, 'shots');
const docs = path.join(work, 'docs');
const papers = path.join(work, 'papers');
const data = path.join(work, 'data');
for (const d of [shots, papers]) fs.mkdirSync(d, { recursive: true });

const log = (...a) => console.log('•', ...a);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(ok ? 'PASS' : 'FAIL', name, detail);
};

(async () => {
  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [project],
    env: { ...process.env, PAPER_READER_DATA_DIR: data },
  });
  const mainLog = [];
  app.process().stdout.on('data', (d) => { mainLog.push(String(d)); process.stdout.write(`[main] ${d}`); });
  app.process().stderr.on('data', (d) => process.stdout.write(`[main!] ${d}`));
  // 폴더 선택 창은 테스트 폴더를 고른 것으로 (창이 뜬 뒤에 바꿔야 시작 중 오류가 없다)
  await app.firstWindow();
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async (w, o) => {
      const opts = o ?? w;
      const isFile = (opts?.properties ?? []).includes('openFile');
      return { canceled: false, filePaths: [isFile ? globalThis.__nextFile : folder] };
    };
  }, papers);
  const setNextFile = (f) => app.evaluate((_e, f) => { globalThis.__nextFile = f; }, f);
  const win = await app.firstWindow();
  win.on('console', (m) => m.type() === 'error' && console.log('[renderer!]', m.text()));
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  win.on('dialog', async (d) => {
    log('alert/confirm:', d.message().slice(0, 120));
    await d.accept();
  });
  await win.waitForSelector('#lib-table', { state: 'attached' });
  await win.screenshot({ path: path.join(shots, '01-library-empty.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));

  // CSP 때문에 waitForFunction을 못 쓰므로 evaluate로 반복 확인
  const until = async (fn, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await win.evaluate(fn)) return;
      await win.waitForTimeout(150);
    }
    throw new Error('시간 초과: ' + fn.toString().slice(0, 120));
  };
  const open = (p) =>
    app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), p);

  // ---- 1. 영문 논문 (DOI → Crossref) ----
  await open(path.join(docs, 'nature14539.pdf'));
  await win.waitForSelector('#paper-dialog[open]', { timeout: 20000 });
  const v = (n) => win.inputValue(`#paper-dialog [name=${n}]`);
  const en = { title: await v('title'), authors: await v('authors'), year: await v('year'), journal: await v('journal'), file: await v('fileName') };
  log('영문 서지', JSON.stringify(en));
  check('영문 논문 감지 + Crossref 서지', /deep learning/i.test(en.title) && /LeCun/.test(en.authors) && en.year === '2015', en.journal);
  check('파일 이름 제안', en.file === 'LeCun(2015)_Deep learning.pdf', en.file);
  await win.screenshot({ path: path.join(shots, '02-paper-dialog-en.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
  await win.click('#paper-dialog button[value=apply]');
  await win.waitForTimeout(800);
  const moved = path.join(papers, 'LeCun(2015)_Deep learning.pdf');
  check('이름 변경 + 논문 폴더로 이동', fs.existsSync(moved) && !fs.existsSync(path.join(docs, 'nature14539.pdf')));
  const chip = await win.textContent('#paper-chip');
  check('논문 모드 표시', /논문/.test(chip) && /LeCun/.test(chip), chip);
  check('제목 표시 갱신', (await win.textContent('#doc-title')) === 'LeCun(2015)_Deep learning.pdf');

  // ---- 2. 글자 선택 → Claude에게 묻기 ----
  await win.waitForSelector('.page[data-page="1"] .textLayer span');
  await win.evaluate(() => {
    const spans = document.querySelectorAll('.page[data-page="1"] .textLayer span');
    const r = document.createRange();
    r.setStart(spans[4].firstChild, 0);
    r.setEnd(spans[6].firstChild, spans[6].textContent.length);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    document.getElementById('viewer').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await win.waitForSelector('#selection-toolbar:not([hidden]) .ask-btn');
  await win.screenshot({ path: path.join(shots, '03-selection-toolbar.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
  await win.click('#selection-toolbar .ask-btn');
  await win.waitForSelector('[data-panel=ask]:not([hidden])');
  const quoteVisible = await win.isVisible('#ask-quote');
  check('질문 패널 + 인용 표시', quoteVisible, (await win.textContent('#ask-quote blockquote')).slice(0, 60));
  check('기본은 구독(Claude Code) 연결', /구독/.test(await win.textContent('.ask-model')), await win.textContent('.ask-model'));
  if (WITH_CLAUDE) {
  // 구독 방식으로 실제 질문 (이 PC의 Claude Code 로그인 상태에 따라 답 또는 로그인 안내)
  await win.fill('#ask-form textarea', '이 부분을 한 문장으로 설명해 주세요.');
  await win.press('#ask-form textarea', 'Enter');
  await until(() => !!(!document.querySelector('#ask-log .msg.pending') && (document.querySelector('#ask-log .msg.error') || document.querySelectorAll('#ask-log .msg.assistant').length)), 180000);
  const cliErr = await win.locator('#ask-log .msg.error').count();
  const cliOut = cliErr ? await win.textContent('#ask-log .msg.error') : await win.textContent('#ask-log .msg.assistant');
  check('구독 방식 질문 → 답변 또는 한국어 안내', cliErr ? /로그인|한도|Claude Code/.test(cliOut) : cliOut.length > 5, cliOut.slice(0, 160));
  await win.screenshot({ path: path.join(shots, '04-ask-cli.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
  if (!cliErr) {
    const chips = await win.locator('#ask-log .msg.assistant .cite-chip').count();
    check('답변에 근거 번호 칩', chips > 0, `칩 ${chips}개`);
    if (chips) {
      await win.locator('#ask-log .msg.assistant .cite-list .cite-chip').first().click();
      await win.waitForSelector('.cite-pop', { timeout: 15000 });
      const found = await win.locator('.hl-cite').count();
      const popText = await win.textContent('.cite-pop');
      check('근거 클릭 → 본문 하이라이트', found > 0, `사각형 ${found}개`);
      check('영어 원문 → 번역 팝업', (await win.locator('.cite-pop .cite-ko').count()) === 1, popText.replace(/\s+/g, ' ').slice(0, 200));
      await win.screenshot({ path: path.join(shots, '04b-cite-popup.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
      const before = await win.evaluate(async () => (await window.api.listAllAnnotations()).length);
      await win.locator('.cite-pop button', { hasText: '메모로 저장' }).click();
      await win.waitForTimeout(500);
      const anns = await win.evaluate(async () => await window.api.listAllAnnotations());
      check('근거를 메모로 저장 (번역이 메모에)', anns.length === before + 1 && anns.some((x) => x.note.startsWith('번역:')) && (await win.locator('.cite-pop').count()) === 0, (anns.find((x) => x.note.startsWith('번역:'))?.note ?? '').slice(0, 80));
    }
  }
  if (!cliErr) {
    const ul = await win.locator('#ask-log .msg.assistant .usage-line').first().textContent().catch(() => '');
    check('답변 아래 토큰 사용량', /입력 [\d,]+ · 출력 [\d,]+ · 캐시 [\d,]+ 토큰 · API였다면 약 \$/.test(ul), ul);
    await until(() => !document.getElementById('ask-usage').hidden, 10000).catch(() => {});
    const du = await win.textContent('#ask-usage');
    check('질문 패널 상단 논문 누적', /이 논문 누적: 질문 1회/.test(du), du);
  }
  if (!cliErr && !process.env.SKIP_FOLLOWUP) {
    // 이어 묻기: 같은 세션으로 이어지고 앞 대화를 기억하는지
    const before = await win.locator('#ask-log .msg.assistant').count();
    await win.fill('#ask-form textarea', '방금 제가 인용해서 물어본 영어 문장의 첫 두 단어만 그대로 적어 주세요.');
    await win.press('#ask-form textarea', 'Enter');
    await until(() => !!(!document.querySelector('#ask-log .msg.pending') && (document.querySelector('#ask-log .msg.error') || document.querySelectorAll('#ask-log .msg.assistant').length >= 2)), 180000);
    const answers = await win.locator('#ask-log .msg.assistant').allTextContents();
    const second = answers[answers.length - 1] ?? '';
    check('이어 묻기: 앞 대화를 기억', answers.length > before && /deep learning/i.test(second), second.replace(/\s+/g, ' ').slice(0, 120));
    const logs = mainLog.join('');
    check('이어 묻기: 같은 세션으로 이어감', /session new [0-9a-f-]{36}/.test(logs) && /session continued [0-9a-f-]{36}/.test(logs), (logs.match(/session (new|continued) \S+/g) ?? []).join(' / '));
  }
  if (cliErr) check('로그인 오류에 [Claude 로그인] 버튼', (await win.locator('#ask-log .msg.error [data-act=cli-login]').count()) === 1);

  } else console.log('SKIP 실제 Claude 질문 (E2E_CLAUDE=1이면 시험)');
  // ---- 3. 설정: 키 저장 (가짜 키) → 질문 → 인증 오류 안내 ----
  await win.click('[data-cmd=settings]');
  await win.waitForSelector('#settings-dialog[open]');
  await win.click('#settings-dialog details.adv > summary'); // 고급 설정 펼치기
  check('설정: Claude Code 감지', /찾았습니다/.test(await win.textContent('#settings-dialog .cli-status')));
  await until(() => !/확인 중/.test(document.querySelector('#settings-dialog .cli-login').textContent), 30000);
  const loginText = await win.textContent('#settings-dialog .cli-login');
  check('설정: 로그인 상태 표시 + 버튼', /로그인/.test(loginText) && (await win.isVisible('#settings-dialog [data-act=cli-login]')), loginText);
  await until(() => !/확인 중/.test(document.querySelector('#settings-dialog .cli-version').textContent), 30000);
  const ver = await win.textContent('#settings-dialog .cli-version');
  check('설정: Claude Code 버전 + 업데이트 버튼', /버전 \d/.test(ver) && (await win.isVisible('#settings-dialog [data-act=cli-update]')), ver);
  const ub = await win.textContent('#settings-dialog .usage-box');
  check('설정: 사용량 (오늘·이번 주·이번 달, 종류별)', /오늘/.test(ub) && /이번 달/.test(ub) && (!WITH_CLAUDE || /질문/.test(ub)) && /claude\.ai/.test(await win.innerHTML('#settings-dialog .usage-box')), ub.replace(/\s+/g, ' ').slice(0, 160));
  await win.screenshot({ path: path.join(shots, '05a-settings-login.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
  await win.check('#settings-dialog [name=provider][value=api]');
  await win.waitForTimeout(300);
  await win.fill('#settings-dialog [name=key]', 'not-a-key');
  await win.click('#settings-dialog [data-act=save-key]');
  await win.waitForTimeout(300);
  await win.fill('#settings-dialog [name=key]', 'sk-ant-test-invalid-key-000');
  await win.click('#settings-dialog [data-act=save-key]');
  await win.waitForTimeout(300);
  const keyStatus = await win.textContent('#settings-dialog .key-status');
  check('API 키 저장', /저장돼/.test(keyStatus), keyStatus);
  const dbFile = fs.readFileSync(path.join(data, 'library.sqlite'));
  check('키가 평문으로 저장되지 않음', !dbFile.includes('sk-ant-test-invalid-key-000'));
  const exposed = await win.evaluate(async () => JSON.stringify(await window.api.getSettings()));
  check('화면 쪽에 키 미노출', !exposed.includes('sk-ant'), exposed);
  await win.screenshot({ path: path.join(shots, '05-settings.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
  await win.click('#settings-dialog button[value=close]');
  await win.fill('#ask-form textarea', '이 문장은 무슨 뜻인가요?');
  await win.press('#ask-form textarea', 'Enter');
  await win.waitForSelector('#ask-log .msg.error', { timeout: 30000 });
  const err = await win.textContent('#ask-log .msg.error');
  check('잘못된 키 → 알기 쉬운 오류', /API 키가 올바르지 않습니다/.test(err), err);
  await win.screenshot({ path: path.join(shots, '06-ask-error.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));

  // ---- 4. 한글 논문 (DOI 없음) → 서지 창은 처음 한 번만 ----
  await open(path.join(docs, '다운로드_123.pdf'));
  await win.waitForSelector('#paper-dialog[open]', { timeout: 20000 });
  const ko = { title: await v('title'), authors: await v('authors'), year: await v('year'), file: await v('fileName') };
  log('한글 서지', JSON.stringify(ko));
  check('한글 논문 감지 + 제목 추측', ko.title === '생성형 인공지능을 활용한 대학원 수업 설계 연구', ko.title);
  check('한국 저자는 이름 전체', ko.file === '김철수(2024)_생성형 인공지능을 활용한 대학원 수업 설계 연구.pdf', ko.file);
  await win.screenshot({ path: path.join(shots, '07-paper-dialog-ko.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
  await win.click('#paper-dialog button[value=later]');
  await win.waitForTimeout(300);

  // ---- 5. 일반 문서 ----
  await open(path.join(docs, 'receipt.pdf'));
  await until(() => !document.getElementById('paper-chip').hidden && /일반/.test(document.getElementById('paper-chip').textContent));
  await win.waitForTimeout(500);
  check('일반 PDF는 창 안 띄움', !(await win.isVisible('#paper-dialog[open]')));

  // 한글 논문 다시 열기 → 창 안 뜸 (처음 한 번만 자동으로 뜸)
  await open(path.join(docs, '다운로드_123.pdf'));
  await until(() => /논문/.test(document.getElementById('paper-chip').textContent) && !/일반/.test(document.getElementById('paper-chip').textContent));
  await win.waitForTimeout(800);
  check('서지 창은 논문마다 처음 열 때만', !(await win.isVisible('#paper-dialog[open]')));

  // ---- 6. 라이브러리 + 컬렉션 ----
  // 카드 미리보기용 메모·하이라이트 (LeCun 논문)
  await win.evaluate(async () => {
    const lib = await window.api.listLibrary();
    const d = lib.find((i) => /Deep learning/.test(i.paper?.title ?? ''));
    const base = { docId: d.doc.id, page: 2, rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.02 }] };
    await window.api.addAnnotation({ ...base, kind: 'highlight', color: '#81c784', text: 'multiple levels of abstraction', note: '' });
    await window.api.addAnnotation({ ...base, kind: 'note', color: '#ffd54f', text: 'representations of data', note: '표현학습 핵심 개념 — 서론에 인용' });
  });
  await win.click('[data-cmd=home]');
  await win.waitForSelector('#lib-table tbody tr[data-id]');
  check('라이브러리 표 3건', (await win.locator('#lib-table tbody tr[data-id]').count()) === 3);
  await win.click('[data-lib=new]');
  await win.fill('#text-dialog input', '선행연구');
  await win.click('#text-dialog button[value=save]');
  await win.waitForSelector('#lib-tree [data-coll]');
  await win.click('#lib-tree [data-node=all]');
  const row = win.locator('#lib-table tbody tr', { hasText: 'Deep learning' });
  // Playwright의 HTML5 끌어놓기는 Electron에서 멈추므로, 같은 이벤트를 직접 보낸다
  await row.click();
  await win.evaluate(() => {
    const tr = [...document.querySelectorAll('#lib-table tbody tr')].find((t) => t.textContent.includes('Deep learning'));
    const target = document.querySelector('#lib-tree [data-coll]');
    const dt = new DataTransfer();
    tr.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await win.waitForTimeout(500);
  const collCount = await win.textContent('#lib-tree [data-coll] .count');
  check('끌어다 컬렉션에 넣기', collCount === '1', collCount);
  await win.click('#lib-tree [data-node=unfiled]');
  check('미분류 2건', (await win.locator('#lib-table tbody tr[data-id]').count()) === 2);
  await win.click('#lib-table th[data-sort=year]');
  await win.click('#lib-tree [data-node=all]');
  await win.fill('#lib-search', '김철수');
  check('검색', (await win.locator('#lib-table tbody tr[data-id]').count()) === 1);
  await win.fill('#lib-search', '표현학습');
  check('검색: 메모 내용까지', (await win.locator('#lib-table tbody tr[data-id]').count()) === 1);
  await win.fill('#lib-search', '');
  await win.screenshot({ path: path.join(shots, '08-library.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));

  // ---- 7. 카드 보기 ----
  await win.click('[data-view-mode=cards]');
  await win.waitForSelector('#lib-cards .paper-card');
  check('카드 보기 3장', (await win.locator('#lib-cards .paper-card').count()) === 3);
  const card = win.locator('#lib-cards .paper-card', { hasText: 'Deep learning' });
  const cardText = await card.textContent();
  check('카드: 저자(연도)·학술지·컬렉션·개수·메모 미리보기',
    /LeCun 외 2명 \(2015\)/.test(cardText) && /Nature/.test(cardText) && /선행연구/.test(cardText) && /하이라이트 1 · 메모 [12]/.test(cardText) && /표현학습/.test(cardText), cardText.replace(/\s+/g, ' ').slice(0, 200));
  check('보기 방식 기억', (await win.evaluate(() => localStorage.getItem('library.view'))) === 'cards');
  await win.screenshot({ path: path.join(shots, '10-cards.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));

  // ---- 8. 우클릭 메뉴 ----
  const koCard = win.locator('#lib-cards .paper-card', { hasText: '생성형' });
  await koCard.click({ button: 'right' });
  await win.waitForSelector('#ctx-menu:not([hidden])');
  await win.hover('#ctx-menu .has-sub');
  await win.screenshot({ path: path.join(shots, '11-context-menu.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
  await win.click('#ctx-menu [data-menu=toggle]');
  await win.waitForTimeout(400);
  await win.keyboard.press('Escape');
  check('우클릭 → 컬렉션에 추가', (await win.textContent('#lib-tree [data-coll] .count')) === '2');
  await win.click('#lib-tree [data-coll]');
  await win.locator('#lib-cards .paper-card', { hasText: '생성형' }).click({ button: 'right' });
  await win.click('#ctx-menu [data-menu=unlink]');
  await win.waitForTimeout(400);
  const remain = await win.locator('#lib-cards .paper-card').count();
  check('우클릭 → 이 컬렉션에서 빼기', remain === 1 && (await win.textContent('#lib-tree [data-node=unfiled] .count')) === '2');
  await win.click('#lib-tree [data-node=all]');
  await win.click('[data-view-mode=list]');
  // ---- 9. 학술지 등재: 목록 파일 가져오기 → 자동 표시 ----
  const ExcelJS = require('exceljs');
  const scopusCsv = path.join(work, 'scopus-sample.csv');
  fs.writeFileSync(scopusCsv, 'Sourcerecord ID,Source Title,ISSN,EISSN,Active or Inactive\n12345,Nature,00280836,14764687,Active\n99999,Some Other Journal,12345678,,Active\n');
  const wosXlsx = path.join(work, 'wos-sample.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('MJL');
  ws.addRow(['Journal title', 'ISSN', 'eISSN', 'Publisher name', 'Web of Science Core Collection']);
  ws.addRow(['NATURE', '0028-0836', '1476-4687', 'NATURE PORTFOLIO', 'Science Citation Index Expanded']);
  await wb.xlsx.writeFile(wosXlsx);
  // 등재 목록이 없으면 등재 칸·거르기를 숨긴다 (예전엔 모든 논문에 '확인 필요'가 붙어 오류처럼 보였음)
  const noIdx = await win.evaluate(() => getComputedStyle(document.querySelector('#lib-table tbody tr .idx-cell')).display === 'none' && document.getElementById('lib-index-filter').hidden);
  check('목록 없을 때 등재 칸·거르기 숨김', noIdx);
  await win.click('[data-cmd=settings]');
  await win.waitForSelector('#settings-dialog[open]');
  await setNextFile(scopusCsv);
  await win.selectOption('#settings-dialog [name=listLabel]', 'SCOPUS');
  await win.click('#settings-dialog [data-act=import-list]');
  await win.waitForTimeout(1500);
  await setNextFile(wosXlsx);
  await win.selectOption('#settings-dialog [name=listLabel]', 'auto');
  await win.click('#settings-dialog [data-act=import-list]');
  await win.waitForTimeout(1500);
  const listsText = await win.textContent('#settings-dialog .journal-lists');
  check('등재 목록 가져오기 (CSV·xlsx)', /SCOPUS/.test(listsText) && /SCIE/.test(listsText), listsText.replace(/\s+/g, ' ').slice(0, 160));
  await win.screenshot({ path: path.join(shots, '12-journal-lists.png'), timeout: 8000 }).catch(() => {});
  await win.click('#settings-dialog button[value=close]');
  await win.waitForTimeout(800);
  const afterIdx = await win.textContent('#lib-table tbody tr:has-text("Deep learning") .idx-cell');
  check('ISSN으로 자동 등재 표시 (SCIE·SCOPUS)', /SCIE/.test(afterIdx) && /SCOPUS/.test(afterIdx), afterIdx);
  const koIdx = await win.textContent('#lib-table tbody tr:has-text("생성형") .idx-cell');
  check('목록에 없는 학술지는 빈 표시(-)', koIdx.trim() === '-', koIdx);
  await win.selectOption('#lib-index-filter', 'wos');
  check('등재 필터 (SSCI·SCIE·A&HCI)', (await win.locator('#lib-table tbody tr[data-id]').count()) === 1);
  await win.selectOption('#lib-index-filter', '');
  await win.screenshot({ path: path.join(shots, '13-library-index.png'), timeout: 8000 }).catch(() => {});

  await win.locator('#lib-table tbody tr', { hasText: 'Deep learning' }).dblclick();
  await until(() => document.body.dataset.view === 'reader');
  check('더블클릭으로 열기', (await win.textContent('#doc-title')) === 'LeCun(2015)_Deep learning.pdf');
  await win.screenshot({ path: path.join(shots, '09-reader-paper.png'), timeout: 8000 }).catch(() => console.log('(스크린샷 건너뜀)'));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'paper-info'));
  await win.waitForSelector('#paper-dialog[open]');
  const pc = await win.textContent('#paper-dialog .pd-colls');
  check('서지 창: 소속 컬렉션 표시', /선행연구/.test(pc), pc);
  const checkedIdx = await win.evaluate(() => [...document.querySelectorAll('#paper-dialog .idx-checks input:checked')].map((c) => c.value).join(','));
  check('서지 창: 등재 체크 (자동)', checkedIdx.includes('SCIE') && checkedIdx.includes('SCOPUS'), checkedIdx);
  // 직접 지정: SSCI 추가 → 수동으로 저장
  await win.check('#paper-dialog .idx-checks input[value="SSCI"]');
  await win.uncheck('#paper-dialog [name=doRename]');
  await win.click('#paper-dialog button[value=apply]');
  // 적용은 비동기(저장·파일 정리)라 끝날 때까지 기다린다 (정해진 시간만 기다리면 느린 때 실패)
  const pmOf = () => win.evaluate(async () => { const l = await window.api.listLibrary(); const it = l.find((i) => /Deep/.test(i.paper?.title ?? '')); return it.paper; });
  let pm = await pmOf();
  for (let k = 0; k < 25 && pm.indexMode !== 'manual'; k++) {
    await win.waitForTimeout(200);
    pm = await pmOf();
  }
  check('등재 직접 지정 (수동)', pm.indexMode === 'manual' && pm.indexing.includes('SSCI'), `${pm.indexMode}: ${pm.indexing.join(',')}`);

  await app.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n결과: ${results.length - failed.length}/${results.length} 통과`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
