// 테스트용 PDF 3개: 영문 논문(DOI 있음), 한글 논문(DOI 없음), 일반 문서
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const fs = require('fs');
const path = require('path');

const out = process.argv[2];
fs.mkdirSync(out, { recursive: true });

const lorem =
  'Deep learning allows computational models that are composed of multiple processing layers to learn representations of data with multiple levels of abstraction.';

async function english() {
  const doc = await PDFDocument.create();
  doc.setTitle('Microsoft Word - draft.docx');
  doc.setAuthor('');
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const bold = await doc.embedFont(StandardFonts.TimesRomanBold);
  for (let i = 1; i <= 6; i++) {
    const p = doc.addPage([595, 842]);
    let y = 780;
    const line = (t, size = 11, f = font) => {
      p.drawText(t, { x: 60, y, size, font: f });
      y -= size + 8;
    };
    if (i === 1) {
      line('Nature 521, 436-444 (2015)  doi:10.1038/nature14539', 9);
      line('Deep learning', 22, bold);
      line('Yann LeCun, Yoshua Bengio, Geoffrey Hinton', 12);
      line('Abstract', 13, bold);
    }
    if (i === 2) line('1. Introduction', 13, bold);
    if (i === 6) line('References', 13, bold);
    for (let k = 0; k < 18; k++) line(`${lorem.slice(0, 80)} (page ${i}, line ${k + 1})`);
  }
  fs.writeFileSync(path.join(out, 'nature14539.pdf'), await doc.save());
}

async function korean() {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setAuthor('김철수');
  doc.setTitle('');
  const font = await doc.embedFont(fs.readFileSync('C:/Windows/Fonts/malgun.ttf'), { subset: true });
  for (let i = 1; i <= 5; i++) {
    const p = doc.addPage([595, 842]);
    let y = 780;
    const line = (t, size = 11) => {
      p.drawText(t, { x: 60, y, size, font });
      y -= size + 8;
    };
    if (i === 1) {
      line('한국교육학회 교육학연구 제62권 제3호 (2024)', 9);
      line('생성형 인공지능을 활용한 대학원 수업 설계 연구', 20);
      line('김철수 · 이영희', 12);
      line('초록', 13);
      line('주제어: 생성형 인공지능, 수업 설계, 대학원 교육', 10);
    }
    if (i === 2) line('I. 서론', 13);
    if (i === 5) line('참고문헌', 13);
    for (let k = 0; k < 18; k++) line(`본 연구는 생성형 인공지능을 수업에 활용하는 방안을 탐색하였다. (${i}쪽 ${k + 1}줄)`);
  }
  fs.writeFileSync(path.join(out, '다운로드_123.pdf'), await doc.save());
}

async function plain() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([595, 842]);
  p.drawText('Receipt #2026-1126', { x: 60, y: 780, size: 18, font });
  p.drawText('Coffee 4.50  Sandwich 7.20  Total 11.70', { x: 60, y: 740, size: 11, font });
  fs.writeFileSync(path.join(out, 'receipt.pdf'), await doc.save());
}

(async () => {
  await english();
  await korean();
  await plain();
  console.log('ok', fs.readdirSync(out));
})();
