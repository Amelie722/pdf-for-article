// 창을 숨겨도(최소화와 같은 상태) 번역용 본문 분석이 멈추지 않는지. 고치기 전처럼 하면 멈추는 것도 함께 확인한다.
// Playwright 없이 실제 앱을 켠다 (hidden-analysis-main.js 설명 참고). 번역은 가짜, 창은 화면 밖·투명·포커스 없음.
// 실행: node tests/e2e/hidden-analysis-test.js <프로젝트> <작업 폴더>   (PAPER_READER_APP_DIR: 다른 곳에 빌드한 앱 폴더)
const { PDFDocument, StandardFonts } = require('pdf-lib');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const [project, work] = process.argv.slice(2);

(async () => {
  fs.mkdirSync(work, { recursive: true });
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.TimesRoman);
  for (let i = 1; i <= 8; i++) {
    const p = d.addPage([595, 842]);
    for (let k = 0; k < 12; k++) p.drawText(`Sentence ${k + 1} of page ${i} explains how learners build mental models.`, { x: 60, y: 780 - k * 45, size: 11, font });
  }
  const pdf = path.resolve(work, 'paper.pdf');
  fs.writeFileSync(pdf, await d.save());

  const env = { ...process.env, PAPER_READER_DATA_DIR: path.resolve(work, 'data'), PAPER_READER_HIDDEN_WINDOW: '1', PAPER_READER_FAKE_CLAUDE: '1', PAPER_READER_FAKE_TRANSLATE: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(path.join(project, 'node_modules/electron/dist/electron.exe'), [path.join(__dirname, 'hidden-analysis-main.js'), path.resolve(process.env.PAPER_READER_APP_DIR || project), pdf], { env, windowsHide: true });
  const results = [];
  let buf = '';
  const onLine = (line) => {
    if (!line.startsWith('CHECK ')) return line.startsWith('오류') && console.log(line);
    const [name, ok, detail] = JSON.parse(line.slice(6));
    results.push(ok);
    console.log(ok ? 'PASS' : 'FAIL', name, detail);
  };
  child.stdout.setEncoding('utf8').on('data', (t) => {
    buf += t;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    lines.forEach(onLine);
  });
  const timer = setTimeout(() => child.kill(), 150_000);
  child.on('close', () => {
    clearTimeout(timer);
    const ok = results.length === 8 && results.every(Boolean);
    console.log(`결과: ${results.filter(Boolean).length}/8 통과`);
    process.exit(ok ? 0 : 1);
  });
})();
