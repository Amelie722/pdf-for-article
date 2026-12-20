// 실제 앱 자동 조작 시험 전체 실행: npm run test:e2e
// - 임시 폴더에 시험용 PDF를 만들고, 앱은 그 폴더의 데이터만 쓴다 (내 라이브러리는 건드리지 않음)
// - 번역은 가짜 번역(PAPER_READER_FAKE_TRANSLATE=1)으로 시험해 Claude 사용량이 들지 않는다
// - 실제 Claude 호출까지 시험하려면: E2E_CLAUDE=1 npm run test:e2e (구독 사용량 조금)
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const project = join(here, '..', '..');
const work = mkdtempSync(join(tmpdir(), 'paper-reader-e2e-'));
// 시험 중 컬렉션 추천 같은 한 번 호출은 가짜 Claude로 (E2E_CLAUDE=1이면 실제 호출)
// 시험 창은 화면 밖·투명·포커스 없음으로 띄운다 (쓰는 중인 화면을 가리거나 입력을 빼앗지 않게). 창을 보며 고칠 때는 E2E_SHOW=1
const env = {
  ...process.env,
  SKIP_FOLLOWUP: '1',
  ...(process.env.E2E_CLAUDE === '1' ? {} : { PAPER_READER_FAKE_CLAUDE: '1' }),
  ...(process.env.E2E_SHOW === '1' ? {} : { PAPER_READER_HIDDEN_WINDOW: '1' }),
};

const run = (name, script, args, extraEnv = {}) => {
  console.log(`\n=== ${name} ===`);
  const r = spawnSync(process.execPath, [join(here, script), ...args], { stdio: 'inherit', env: { ...env, ...extraEnv } });
  return { name, ok: r.status === 0 };
};

console.log('빌드…');
execFileSync(process.execPath, [join(project, 'build/build.mjs')], { stdio: ['ignore', 'ignore', 'inherit'] });
// 시험용 PDF는 따로 만들어 두고 각 시험이 사본을 쓴다 (1번 시험이 파일 이름을 바꾸고 옮기기 때문)
const fixtures = join(work, 'fixtures');
execFileSync(process.execPath, [join(here, 'make-pdfs.js'), fixtures], { stdio: 'inherit' });
mkdirSync(join(work, 'main', 'docs'), { recursive: true });
for (const f of ['nature14539.pdf', '다운로드_123.pdf', 'receipt.pdf']) copyFileSync(join(fixtures, f), join(work, 'main', 'docs', f));

const results = [];
// 1) 전체 기능 (논문 감지·서지·라이브러리·컬렉션·카드·등재·설정·질문 화면)
results.push(run('전체 기능', 'run.js', [project, join(work, 'main')]));

// 2) 번역 (가짜 번역): 시험용 영문 논문 사본으로
mkdirSync(join(work, 'tr'), { recursive: true });
const trPdf = join(work, 'tr', 'paper.pdf');
copyFileSync(join(fixtures, 'nature14539.pdf'), trPdf);
results.push(run('번역·나란히 보기·연결 주석', 'tr-run.js', [project, join(work, 'tr', 'work'), trPdf], { PAPER_READER_FAKE_TRANSLATE: '1' }));
const trData = join(work, 'tr', 'work', 'data');

// 3) 번역본 위에서: 폭 맞춤, 글자 선택, 하이라이트 없는 메모
results.push(run('폭 맞춤 (선택한 쪽)', 'fit-test.js', [project, trData, trPdf], { PAPER_READER_FAKE_TRANSLATE: '1' }));
results.push(run('번역본 글자 선택 (줄 단위)', 'select-test.js', [project, trData, trPdf], { PAPER_READER_FAKE_TRANSLATE: '1' }));
results.push(run('메모만·붙임 메모', 'memo-test.js', [project, trData, trPdf], { PAPER_READER_FAKE_TRANSLATE: '1' }));

// 4) 확대·실행 취소
mkdirSync(join(work, 'zu'), { recursive: true });
const zuPdf = join(work, 'zu', 'paper.pdf');
copyFileSync(join(fixtures, 'nature14539.pdf'), zuPdf);
results.push(run('휠 확대·실행 취소', 'zoom-undo.js', [project, join(work, 'zu'), zuPdf]));

// 5) 중요 표시 (1번 시험의 라이브러리 사용)
results.push(run('중요 표시 ★', 'star-test.js', [project, join(work, 'main', 'data')]));

// 6) 서지 찾기: 참고문헌 DOI에 속지 않기, 제목으로 찾기, 잘못 저장된 서지 고치기
mkdirSync(join(work, 'bib'), { recursive: true });
const bibPdf = join(work, 'bib', 'ijaseit.pdf');
copyFileSync(join(fixtures, 'ijaseit.pdf'), bibPdf);
results.push(run('서지 찾기 (DOI 없는 논문)', 'biblio-test.js', [project, join(work, 'bib', 'data'), bibPdf]));
mkdirSync(join(work, 'bib2'), { recursive: true });
for (const f of ['kace.pdf', 'lookalike.pdf']) copyFileSync(join(fixtures, f), join(work, 'bib2', f));
results.push(run('서지 찾기 2 (한국 논문·비슷한 제목)', 'biblio2-test.js', [project, join(work, 'bib2', 'data'), join(work, 'bib2', 'kace.pdf'), join(work, 'bib2', 'lookalike.pdf')]));

// 7) 문서 닫기: 글자 조각이 많은 번역본을 연 채 라이브러리로 가기·다시 열기
mkdirSync(join(work, 'cl'), { recursive: true });
const clPdf = join(work, 'cl', 'dense.pdf');
copyFileSync(join(fixtures, 'dense.pdf'), clPdf);
results.push(run('문서 닫기 (글자 많은 번역본)', 'close-test.js', [project, join(work, 'cl', 'data'), clPdf]));

// 8) 표 번역: 표를 칸 단위로 나눠 번역
mkdirSync(join(work, 'tb'), { recursive: true });
const tbPdf = join(work, 'tb', 'tables.pdf');
copyFileSync(join(fixtures, 'tables.pdf'), tbPdf);
results.push(run('표 번역 (칸 단위)', 'table-test.js', [project, join(work, 'tb', 'data'), tbPdf]));

// 9) 첫 실행 안내·다운로드 폴더 지켜보기·읽기 상태·이어 읽기·서지 창 처음 한 번·앱 안 확인 창
mkdirSync(join(work, 'ux'), { recursive: true });
results.push(run('첫 실행·다운로드 도착·읽기 상태', 'ux-test.js', [project, join(work, 'ux', 'data'), join(fixtures, 'nature14539.pdf')]));

// 10) 라이브러리에서 삭제·되돌리기·컬렉션 칩·일반 문서 컬렉션·서지 창 컬렉션
mkdirSync(join(work, 'del'), { recursive: true });
results.push(run('라이브러리 삭제·컬렉션 칩·일반 문서 컬렉션', 'delete-test.js', [project, join(work, 'del'), fixtures]));

// 11) 논문 → MD (쪽 표시·절 제목·글자 없는 PDF·이름 변경·삭제 따라가기)
mkdirSync(join(work, 'md'), { recursive: true });
results.push(run('논문 MD 만들기', 'markdown-test.js', [project, join(work, 'md'), fixtures]));

// 12) 같은 논문 중복 (같은 파일 다시 열기·DOI 같음·제목 같음·다른 논문임·이름 충돌)
mkdirSync(join(work, 'dup'), { recursive: true });
results.push(run('같은 논문 중복', 'duplicate-test.js', [project, join(work, 'dup'), fixtures]));

// 13) 다른 프로그램이 연 파일 이름 바꾸기 (Windows 파일 잠금)
mkdirSync(join(work, 'lock'), { recursive: true });
results.push(run('다른 프로그램이 연 파일', 'lock-test.js', [project, join(work, 'lock'), fixtures]));

// 14) 여러 논문에 같은 질문 (논문별 답 표, 가짜 Claude)
mkdirSync(join(work, 'cmp'), { recursive: true });
results.push(run('여러 논문 질문 표', 'compare-test.js', [project, join(work, 'cmp'), fixtures]));

// 15) 이동 기록 (뒤로·앞으로)
mkdirSync(join(work, 'nav'), { recursive: true });
results.push(run('뒤로·앞으로', 'nav-test.js', [project, join(work, 'nav'), fixtures]));

// 16) 본문에서 찾기 (Ctrl+F)
mkdirSync(join(work, 'find'), { recursive: true });
results.push(run('본문에서 찾기', 'find-test.js', [project, join(work, 'find'), fixtures]));

// 17) 인쇄 (프린터를 쓰지 않고 파일로만)
mkdirSync(join(work, 'print'), { recursive: true });
results.push(run('인쇄', 'print-test.js', [project, join(work, 'print')]));

// 18) 영어 논문의 번역 여부 표시
mkdirSync(join(work, 'trtag'), { recursive: true });
results.push(run('번역 여부 표시', 'translation-tag-test.js', [project, join(work, 'trtag'), fixtures]));

// 19) 논문을 바꿔도 번역·서지·질문이 섞이지 않는지
mkdirSync(join(work, 'switch'), { recursive: true });
results.push(run('논문을 바꿔도 섞이지 않기', 'doc-switch-test.js', [project, join(work, 'switch')]));

// 20) 폴더 컬렉션
mkdirSync(join(work, 'folder'), { recursive: true });
results.push(run('폴더 컬렉션', 'folder-test.js', [project, join(work, 'folder')]));

// 21) 하이라이트 번역
mkdirSync(join(work, 'hlko'), { recursive: true });
results.push(run('하이라이트 번역', 'highlight-ko-test.js', [project, join(work, 'hlko'), fixtures]));

// 21-1) 고르기만 했을 때의 번역 (선택 메뉴 아래)
mkdirSync(join(work, 'dragko'), { recursive: true });
results.push(run('고른 글 번역', 'drag-translate-test.js', [project, join(work, 'dragko'), fixtures]));

// 22) 방금 만든 컬렉션을 어디서나 바로 고르기
mkdirSync(join(work, 'collmenu'), { recursive: true });
results.push(run('새 컬렉션이 보이는지', 'collection-menu-test.js', [project, join(work, 'collmenu')]));

// 23) 번역이 끊기지 않고 차례로 끝까지
mkdirSync(join(work, 'trq'), { recursive: true });
results.push(run('번역 줄 세우기', 'translate-queue-test.js', [project, join(work, 'trq')]));

// 24) 창을 숨겨도 번역용 분석이 이어지는지 (Playwright 없이)
results.push(run('창을 숨긴 채 분석', 'hidden-analysis-test.js', [project, join(work, 'hidden')]));

// 25) Claude 연결 (MCP): 읽기, 쓰기·되돌리기, 앱에서 확인, 예상·상한, 통로, 저장 재시도
mkdirSync(join(work, 'mcp'), { recursive: true });
results.push(run('Claude 연결 (MCP)', 'mcp-test.js', [project, join(work, 'mcp'), fixtures]));

// 26) 논문 요약·내 연구 메모·서지 창 옮기기 (가짜 Claude)
mkdirSync(join(work, 'sum'), { recursive: true });
results.push(run('논문 요약·서지 창', 'summary-test.js', [project, join(work, 'sum'), fixtures]));

// 27) 하루 한 번 중복 점검
mkdirSync(join(work, 'collcheck'), { recursive: true });
results.push(run('하루 한 번 중복 점검', 'collection-check-test.js', [project, join(work, 'collcheck')]));

// 29) 빌드가 겹쳐도 켜 둔 앱의 파일이 없어지지 않고, 논문을 못 열면 이유를 알림
mkdirSync(join(work, 'openfail'), { recursive: true });
results.push(run('빌드 중에도 열기·열기 실패 알림', 'open-failure-test.js', [project, join(work, 'openfail'), fixtures]));

console.log('\n=== 요약 ===');
for (const r of results) console.log(`${r.ok ? '통과' : '실패'}  ${r.name}`);
const failed = results.filter((r) => !r.ok).length;
if (!failed) rmSync(work, { recursive: true, force: true });
else console.log(`시험 파일은 남겨 두었습니다: ${work}`);
process.exit(failed ? 1 : 0);
