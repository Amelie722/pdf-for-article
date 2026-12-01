// 서지 찾기 2 (인터넷 필요): 한국 학술지 논문은 한글 제목·한글 저자, 제목 낱말만 겹치는 남의 서지는 쓰지 않기
const { _electron: electron } = require('playwright-core');
const path = require('path');
const [project, dataDir, korPdf, lookPdf] = process.argv.slice(2);
const results = [];
const check = (n, ok, d = '') => (results.push(ok), console.log(ok ? 'PASS' : 'FAIL', n, d));
(async () => {
  const app = await electron.launch({ executablePath: path.join(project, 'node_modules/electron/dist/electron.exe'), args: [project], env: { ...process.env, PAPER_READER_DATA_DIR: dataDir } });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await win.waitForSelector('#lib-table', { state: 'attached' });
  const metaOf = async (p) => {
    await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('documents:open-path-event', p), p);
    const name = path.basename(p);
    for (let k = 0; k < 160; k++) {
      const m = await win.evaluate(async (fn) => (await window.api.listLibrary()).find((x) => x.doc.fileName === fn)?.paper ?? null, name);
      if (m) {
        await win.waitForTimeout(300);
        if (await win.isVisible('#paper-dialog[open]')) await win.click('#paper-dialog button[value=later]');
        return m;
      }
      await win.waitForTimeout(250);
    }
    return null;
  };
  const kor = await metaOf(korPdf);
  const authors = (kor?.authors ?? []).map((a) => a.family).join(', ');
  console.log('한국 논문', JSON.stringify({ title: kor?.title, authors, doi: kor?.doi, journal: kor?.journal }));
  check('한국 논문: 한글 제목 (서지 기관의 영문 제목 대신)', kor?.title === '생성형 AI 기반 학생평가 플랫폼 연구', kor?.title);
  check('한국 논문: PDF에 적힌 한글 저자', authors === '신상윤, 강신천', authors);
  check('한국 논문: DOI·학술지는 서지 기관에서', /kace\.2026/i.test(kor?.doi ?? '') && /Computer Education/i.test(kor?.journal ?? ''), `${kor?.doi} · ${kor?.journal}`);

  const look = await metaOf(lookPdf);
  console.log('비슷한 제목', JSON.stringify({ title: look?.title, doi: look?.doi, source: look?.source }));
  check('제목 낱말만 겹치는 남의 책을 서지로 쓰지 않음', !/our Own Good/i.test(look?.title ?? '') && !look?.doi, `${look?.title} · ${look?.doi}`);
  check('못 찾으면 PDF의 제목 그대로', /Too Smart for Its Own Good\? Cognitive Fidelity/.test(look?.title ?? ''), look?.title);

  await app.close();
  console.log(`결과: ${results.filter(Boolean).length}/${results.length} 통과`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
