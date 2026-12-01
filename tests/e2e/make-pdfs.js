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

// 첫 쪽에 DOI가 없고, 참고문헌에만 남의 DOI가 있는 논문 (예전엔 참고문헌 DOI로 엉뚱한 서지를 가져왔다)
async function noDoi() {
  const doc = await PDFDocument.create();
  doc.setTitle('Microsoft Word - Seung-Ju 05_AAP');
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  for (let i = 1; i <= 5; i++) {
    const p = doc.addPage([595, 842]);
    let y = 780;
    const line = (t, size = 10) => {
      p.drawText(t, { x: 50, y, size, font });
      y -= size + 7;
    };
    if (i === 1) {
      line('Vol.14 (2024) No. 6', 9);
      line('ISSN: 2088-5334', 9);
      line('Effect of Artificial Intelligence Convergence Education', 17);
      line('Using ChatGPT on Computational Thinking of High School Students', 17);
      line('in Korea', 17);
      line('Seung-Ju Hong, Youngjun Lee, Seong-Won Kim', 11);
      line('Abstract - Artificial intelligence (AI) has been integrated into various fields.', 9);
      line('Keywords - ChatGPT; computational thinking; chatbot', 9);
      line('I. INTRODUCTION', 11);
    }
    if (i === 5) {
      line('REFERENCES', 11);
      line('[1] J. McCarthy, "From here to human-level AI," Artificial Intelligence, vol. 171, 2007, doi: 10.1016/j.artint.2007.10.009.', 8);
    }
    for (let k = 0; k < 20; k++) line(`Students used generative AI to solve problems with computational thinking. (page ${i}, line ${k + 1})`);
  }
  fs.writeFileSync(path.join(out, 'ijaseit.pdf'), await doc.save());
}

// 글자 조각이 많은 쪽 (두 단, 쪽당 150줄 남짓): pdf.js 글자 흐름의 한 번에 보내는 양(100개)을 넘긴다
async function dense() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  for (let i = 1; i <= 3; i++) {
    const p = doc.addPage([595, 842]);
    for (const [x0, col] of [[40, 'L'], [310, 'R']]) {
      for (let k = 0; k < 76; k++) {
        p.drawText(`Learners solve problems with AI tools in class. (${col}${i}-${k + 1})`, { x: x0, y: 800 - k * 10, size: 7.5, font });
      }
    }
  }
  fs.writeFileSync(path.join(out, 'dense.pdf'), await doc.save());
}

// 표가 있는 쪽: 칸 사이 빈틈이 있는 표, 칸 안 줄바꿈 표, 한 조각으로 붙은 숫자 표, 그 앞뒤 문단
async function tables() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const p = doc.addPage([595, 842]);
  let y = 790;
  const t = (s, x, size = 9) => p.drawText(s, { x, y, size, font });
  const prose = [
    'Computational thinking is widely regarded as a core competency for students in the age of artificial',
    'intelligence. This study examined how an AI chatbot program affected high school students and their',
    'problem solving. Table 1 summarizes the results of both groups before the program was conducted.',
  ];
  for (const l of prose) {
    t(l, 60, 10);
    y -= 14;
  }
  y -= 10;
  t('TABLE 1 RESULTS BY GROUP IN THE PRE-TEST', 200, 8);
  y -= 14;
  const row = (cells) => {
    for (const [s, x] of cells) t(s, x);
    y -= 11;
  };
  row([['Factor', 60], ['Group', 200], ['N', 262], ['M', 302], ['SD', 342]]);
  row([['Abstraction', 60], ['Con.', 200], ['42', 262], ['3.69', 302], ['.78', 342]]);
  row([['Exp.', 200], ['53', 262], ['3.76', 302], ['.78', 342]]);
  row([['Algorithmic thinking', 60], ['Con.', 200], ['42', 262], ['3.60', 302], ['.80', 342]]);
  row([['Exp.', 200], ['53', 262], ['3.53', 302], ['.83', 342]]);
  y -= 14;
  t('TABLE 2 SUBJECTS FOR AI CONVERGENCE', 200, 8);
  y -= 14;
  row([['Subject', 60], ['Achievement Criteria', 180]]);
  row([['Convergence', 60], ['You can investigate cases of the use', 180]]);
  row([['Science', 60], ['of digital tools including AI and evaluate', 180]]);
  row([['Exploration', 60], ['their significance in scientific inquiry.', 180]]);
  row([['Creative', 60], ['Through engineering design projects, students', 180]]);
  row([['Engineering', 60], ['explore and solve complex problems.', 180]]);
  y -= 14;
  t('TABLE 3 CONSISTS OF CTS', 200, 8);
  y -= 14;
  // 칸이 한 조각으로 붙어 나오는 표 (띄어쓰기로만 칸을 나눔)
  for (const s of ['Factor     N     Alpha', 'Abstraction     3     .86', 'Decomposition     3     .85', 'Evaluation     4     .90']) {
    t(s, 60);
    y -= 11;
  }
  y -= 14;
  const after = [
    'In the pre-test, the control group scored slightly higher than the experimental group. However, the',
    'difference was not statistically significant, which confirms that both groups were comparable.',
  ];
  for (const l of after) {
    t(l, 60, 10);
    y -= 14;
  }
  fs.writeFileSync(path.join(out, 'tables.pdf'), await doc.save());
}

// 한국 학술지 논문: 첫 쪽에 한글 제목·한글 저자 줄·DOI (서지 기관은 영문 제목·로마자 저자만 줌)
async function koreanJournal() {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(fs.readFileSync('C:/Windows/Fonts/malgun.ttf'), { subset: true });
  for (let i = 1; i <= 4; i++) {
    const p = doc.addPage([595, 842]);
    let y = 780;
    const line = (t, size = 10) => {
      p.drawText(t, { x: 60, y, size, font });
      y -= size + 8;
    };
    if (i === 1) {
      line('THE JOURNAL OF KOREAN ASSOCIATION OF COMPUTER EDUCATION  Volume 29, Issue 4, 2026  DOI: 10.32431/kace.2026.29.4.002', 7);
      line('생성형 AI 기반 학생평가 플랫폼 연구', 18);
      line('신상윤 * ․ 강신천 **', 11);
      line('요약', 12);
    }
    for (let k = 0; k < 16; k++) line(`본 연구는 생성형 AI 기반 학생평가 플랫폼을 개발하고 그 효과를 살펴보았다. (${i}쪽 ${k + 1}줄)`);
    if (i === 4) line('참고문헌', 12);
  }
  fs.writeFileSync(path.join(out, 'kace.pdf'), await doc.save());
}

// DOI 없는 새 논문: 제목 낱말이 겹치는 남의 책("Too Smart for our Own Good")을 서지로 쓰면 안 된다
async function lookalike() {
  const doc = await PDFDocument.create();
  doc.setTitle('');
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  for (let i = 1; i <= 4; i++) {
    const p = doc.addPage([595, 842]);
    let y = 780;
    const line = (t, size = 10) => {
      p.drawText(t, { x: 60, y, size, font });
      y -= size + 8;
    };
    if (i === 1) {
      line('Too Smart for Its Own Good? Cognitive Fidelity and', 16);
      line('Competence Leakage in LLM Simulations of Young Learners', 16);
      line('Zhen Xu, Columbia University', 11);
      line('Abstract', 12);
    }
    for (let k = 0; k < 18; k++) line(`LLM-based learner simulators are used in our own education research to keep good fidelity. (${i}-${k + 1})`);
    if (i === 4) line('References', 12);
  }
  fs.writeFileSync(path.join(out, 'lookalike.pdf'), await doc.save());
}

(async () => {
  await koreanJournal();
  await lookalike();
  await tables();
  await dense();
  await noDoi();
  await english();
  await korean();
  await plain();
  console.log('ok', fs.readdirSync(out));
})();
