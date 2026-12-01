// 문서 → MD (논문·일반 문서 모두): PDF 옆에 MD 만들기(쪽 표시·절 제목·서지 머리), 글자 없는 PDF 표시, 이름 변경 따라가기,
// 파일이 없어지면 다시 만들 대상, 라이브러리 삭제(파일도 휴지통) 때 MD도 휴지통으로.
// 창은 화면 밖·투명·포커스 없음으로 띄우고 정말 안 보이는지 먼저 확인한다.
// 실행: node tests/e2e/markdown-test.js <프로젝트> <작업 폴더> <시험용 PDF 폴더>
const { _electron: electron } = require('playwright-core');
const { PDFDocument, rgb } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const [project, work, fixtures] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
const docs = path.join(work, 'docs');
const trash = path.join(work, 'fake-trash');
fs.mkdirSync(docs, { recursive: true });
const en = path.join(docs, 'deep.pdf');
const ko = path.join(docs, 'korean.pdf');
const scan = path.join(docs, 'scan.pdf');
fs.copyFileSync(path.join(fixtures, 'nature14539.pdf'), en);
fs.copyFileSync(path.join(fixtures, '다운로드_123.pdf'), ko);

(async () => {
  // 글자 없는 PDF (스캔본 흉내: 도형만)
  const d = await PDFDocument.create();
  for (let i = 0; i < 2; i++) d.addPage([595, 842]).drawRectangle({ x: 60, y: 400, width: 300, height: 200, color: rgb(0.6, 0.6, 0.6) });
  fs.writeFileSync(scan, await d.save());

  const app = await electron.launch({
    executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'),
    args: [process.env.PAPER_READER_APP_DIR || project],
    env: { ...process.env, PAPER_READER_DATA_DIR: path.join(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_TRASH: trash, PAPER_READER_FAKE_CLAUDE: '1' },
  });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  const vis = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const b = w.getBounds();
    const onScreen = screen.getAllDisplays().some(({ bounds: a }) => b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y);
    return { onScreen, opacity: w.getOpacity(), focusable: w.isFocusable() };
  });
  const hidden = !vis.onScreen && vis.opacity === 0 && !vis.focusable;
  check('시험 창이 화면에 안 보이고 포커스를 받지 않음', hidden, JSON.stringify(vis));
  if (!hidden) {
    await app.close();
    process.exit(1);
  }
  await win.waitForSelector('#lib-table', { state: 'attached' });

  const ids = await win.evaluate(async (list) => {
    const out = [];
    for (const [p, meta] of list) {
      const { doc } = await window.api.openPath(p);
      await window.api.updatePaper(doc.id, { isPaper: true, confirmed: true, promptState: 'done', ...meta });
      out.push(doc.id);
    }
    return out;
  }, [
    [en, { title: 'Deep learning', authors: [{ family: 'LeCun', given: 'Yann' }], year: 2015, journal: 'Nature', doi: '10.1038/nature14539' }],
    [ko, { title: '생성형 인공지능을 활용한 대학원 수업 설계 연구', authors: [{ family: '김철수', given: '' }], year: 2024 }],
    [scan, { title: '스캔 논문' }],
  ]);
  const [enId, koId, scanId] = ids;
  const pendingBefore = await win.evaluate(() => window.api.markdownPending());
  check('MD가 없는 논문 3편이 만들 대상', ids.every((id) => pendingBefore.includes(id)), String(pendingBefore.length));
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'markdown-run' })));
  let sum;
  for (let k = 0; k < 60; k++) {
    await win.waitForTimeout(250);
    sum = await win.evaluate(() => window.api.markdownSummary());
    if (sum.done + sum.errors.length >= 3) break;
  }
  check('백그라운드로 3편 처리 (실패 없음)', sum.done === 3 && !sum.errors.length, JSON.stringify(sum));

  const enMd = path.join(docs, 'deep.md');
  const koMd = path.join(docs, 'korean.md');
  const enText = fs.existsSync(enMd) ? fs.readFileSync(enMd, 'utf8') : '';
  const koText = fs.existsSync(koMd) ? fs.readFileSync(koMd, 'utf8') : '';
  check('PDF 옆에 같은 이름의 MD', !!enText && !!koText);
  check('서지 머리: 제목·저자·연도·DOI·문서 ID·변환기 버전', /^---\ntitle: "Deep learning"/.test(enText) && /LeCun, Yann/.test(enText) && /year: 2015/.test(enText) && /doi: "10.1038\/nature14539"/.test(enText) && enText.includes(`doc_id: ${enId}`) && /converter_version: \d+/.test(enText), enText.slice(0, 300).replace(/\n/g, ' | '));
  const pageMarks = (enText.match(/<!-- p\.\d+ -->/g) ?? []).length;
  check('쪽마다 표시 (<!-- p.N -->)', pageMarks === 6, String(pageMarks));
  check('절 제목: Abstract·Introduction·References', /^## Abstract$/m.test(enText) && /^## 1\. Introduction$/m.test(enText) && /^## References$/m.test(enText), (enText.match(/^#+ .*$/gm) ?? []).join(' / '));
  check('표준 절 열쇠를 머리에 기록', /sections: \[abstract, introduction, references\]/.test(enText), (enText.match(/sections: .*/) ?? [''])[0]);
  check('한글 논문: 서론·참고문헌 절 제목과 쪽 표시', /^## I\. 서론$/m.test(koText) && /^## 참고문헌$/m.test(koText) && (koText.match(/<!-- p\.\d+ -->/g) ?? []).length === 5, (koText.match(/^#+ .*$/gm) ?? []).join(' / '));
  check('첫 쪽 학술지 머리글은 제목(#)으로 만들지 않음', !/^#+ 한국교육학회/m.test(koText));
  check('글자 없는 PDF는 MD를 만들지 않고 "글자 없음"으로 기록', !fs.existsSync(path.join(docs, 'scan.md')) && sum.notext.some((x) => x.docId === scanId));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'home'));
  await win.waitForTimeout(600);
  check('목록에 "MD 글자 없음" 표시', /MD 글자 없음/.test(await win.textContent(`#lib-table tr[data-id="${scanId}"]`)));
  check('라이브러리 머리에 글자 없음 수', /글자 없음 1/.test((await win.textContent('#lib-md-status')) ?? '') && (await win.isVisible('#lib-md-status')));
  check('다 만든 뒤 만들 대상 없음', (await win.evaluate(() => window.api.markdownPending())).length === 0);

  // 새로 들어온 문서는 [적용]하기 전에는 PDF 옆에 MD를 만들지 않는다. 꼭 필요할 때(여러 논문 질문)는 앱 데이터 폴더에,
  // 논문이 아닌 문서도 서지 창에서 [적용]하면 PDF 옆에 (kind: document)
  const plain = path.join(docs, 'receipt.pdf');
  fs.copyFileSync(path.join(fixtures, 'receipt.pdf'), plain);
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), plain);
  const plainMd = path.join(docs, 'receipt.md');
  await win.waitForTimeout(7000);
  const plainId = await win.evaluate(async () => (await window.api.listLibrary()).find((i) => i.doc.fileName === 'receipt.pdf').doc.id);
  const item = () => win.evaluate(async (id) => (await window.api.listLibrary()).find((i) => i.doc.id === id), plainId);
  check('열기만 한 문서는 MD를 만들지 않고 만들 대상도 아님 (오류로도 보이지 않음)',
    !fs.existsSync(plainMd) && !(await win.evaluate(() => window.api.markdownPending())).includes(plainId) && (await item()).markdown === null && (await win.evaluate(() => window.api.markdownSummary())).waiting === 1);
  check('MD가 없어도 언어는 판별해 둠', !!(await item()).language, (await item()).language);
  check('꼭 필요할 때는 그 문서만 만들 대상', (await win.evaluate((id) => window.api.markdownPending([id]), plainId)).join() === plainId);
  const early = await win.evaluate((id) => window.api.saveMarkdown(id, { status: 'ok', md: '---\nconverter: paper-reader-md\n---\n<!-- p.1 -->\n', pages: 1 }), plainId);
  check('적용 전에 필요해서 만든 MD는 앱 데이터 폴더에 (PDF 옆에는 없음)', early.path.startsWith(path.join(work, 'data')) && fs.existsSync(early.path) && !fs.existsSync(plainMd), early.path);
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('app:command', { detail: 'paper-info' })));
  await win.waitForSelector('#paper-dialog[open]');
  if (await win.isChecked('#paper-dialog [name=isPaper]')) await win.uncheck('#paper-dialog [name=isPaper]');
  await win.click('#paper-dialog button[value=apply]');
  for (let k = 0; k < 40 && !fs.existsSync(plainMd); k++) await win.waitForTimeout(250);
  await win.waitForTimeout(500);
  const plainText = fs.existsSync(plainMd) ? fs.readFileSync(plainMd, 'utf8') : '';
  check('[적용]하면 PDF 옆으로 옮겨 새로 만들고 앱 데이터 폴더의 것은 치움', !!plainText && !fs.existsSync(early.path));
  check('일반 문서도 [적용]하면 MD (kind: document)', /kind: document/.test(plainText) && /<!-- p\.1 -->/.test(plainText), plainText.slice(0, 160).replace(/\n/g, ' | '));
  check('논문 MD에는 kind: paper', /kind: paper/.test(enText));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'home'));
  await win.waitForTimeout(400);

  // 이름 변경 → MD도 따라감
  await win.evaluate(async (id) => {
    await window.api.renameDocument(id, 'LeCun(2015)_Deep learning.pdf');
    await window.api.followMarkdown(id);
  }, enId);
  const renamedMd = path.join(docs, 'LeCun(2015)_Deep learning.md');
  check('PDF 이름을 바꾸면 MD도 같은 이름으로', fs.existsSync(renamedMd) && !fs.existsSync(enMd));
  // MD 파일이 없어지면 다시 만들 대상
  fs.unlinkSync(koMd);
  check('MD 파일이 없어지면 다시 만들 대상', (await win.evaluate(() => window.api.markdownPending())).includes(koId));
  // 라이브러리에서 삭제 + 파일도 휴지통 → MD도 휴지통으로
  await win.evaluate((id) => window.api.deleteDocuments([id], { trashFiles: true }), enId);
  check('삭제(파일도 휴지통): MD도 휴지통으로', !fs.existsSync(renamedMd) && fs.existsSync(path.join(trash, 'LeCun(2015)_Deep learning.md')));

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
