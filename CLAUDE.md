# 개발 규칙 (Claude용)

- 사용자는 개발 경험이 없다. 설명은 비개발자 기준, 한국어, 개조식.
- 문제를 고칠 때는 보고된 그 경우만 막는 임시방편을 쓰지 않는다. 증상이 생기는 근본 원인(구조)을 찾아 고치고, 같은 원인이 다른 곳에도 있는지 찾아보고, 그 성질 자체를 재는 시험을 넣는다. 보고에는 원인을 설명한다.
- 대상 OS: Windows. 설치 파일은 GitHub Actions(windows-latest)에서 만든다. 리눅스 컨테이너에서는 wine 문제로 NSIS 빌드가 안 된다.
- 확장성이 요구사항이다:
  - 기능은 `src/main/modules/*`, `src/renderer/modules/*`의 모듈 단위로 추가하고 `index.ts`에 등록한다.
  - 모듈 간 연결은 `src/renderer/bus.ts` 이벤트로 한다. 이벤트를 추가하면 `BusEvents`에 타입을 적는다.
  - IPC: `src/shared/types.ts`의 `Api`에 함수를 넣고, `Channels`에 **같은 이름의 키**로 `모듈:동작` 채널을 넣는다. `preload.ts`는 `Channels`로 자동 연결하므로 고치지 않는다 (빠진 채널은 타입 검사에서 걸림). main 쪽은 모듈에서 `handle(Channels.이름, …)`.
  - DB 스키마 변경은 `src/main/db.ts`의 `MIGRATIONS` 끝에 추가만 한다. 기존 항목은 고치지 않는다.
- 문서 ID는 파일 내용의 SHA-256. 이름 변경·이동 후에도 주석이 유지되는 근거이므로 바꾸지 않는다.
- 주석 좌표는 페이지 대비 비율(0~1). 확대 배율에 의존하는 값을 저장하지 않는다.
- 사용자가 화면 문제를 알리면 먼저 사용자가 켜 둔 앱을 본다: 개발 앱은 `npm run start:debug`(127.0.0.1:9333 디버그 포트)로 켜 두고, Playwright `connectOverCDP`로 붙어 읽기만 한다(누르거나 바꾸지 않음).
- 확인: `npm run typecheck` → `npm run test:e2e` (빌드 + `tests/e2e/*`의 실제 앱 조작 시험 전체, Playwright `_electron`).
  - 시험은 임시 폴더에서 `PAPER_READER_DATA_DIR`(데이터)·`PAPER_READER_FAKE_TRANSLATE=1`(가짜 번역)로 돌아 내 라이브러리·구독 사용량을 건드리지 않는다. 개발 모드 기본 데이터는 `%USERPROFILE%\PaperReader-dev` (AppData는 Claude 데스크톱 앱 안에서 켜면 그 앱 전용 폴더로 바뀌므로 쓰지 않는다).
  - 실제 Claude 호출까지: `E2E_CLAUDE=1`. 새 기능을 넣으면 `tests/e2e`에 시험을 추가하고 `run-all.mjs`에 등록한다.
  - 앱 CSP 때문에 Playwright `waitForFunction`은 안 된다. `evaluate`를 반복 호출해 기다린다.
  - 시험 창은 `PAPER_READER_HIDDEN_WINDOW=1`로 화면 밖·투명·포커스 없음으로 띄운다(`run-all.mjs` 기본값, 보면서 고칠 때 `E2E_SHOW=1`). 사용자가 앱을 쓰는 중에 보이는 시험 창을 띄우지 않는다. 휴지통 시험은 `PAPER_READER_FAKE_TRASH`(가짜 휴지통 폴더).
- 라이브러리에서 삭제는 `documents.deleted_at`로 숨기기만 한다(되돌리기·같은 PDF 다시 넣으면 되살아남). 문서 **목록**을 만드는 쿼리는 모두 `ACTIVE_DOC`(`deleted_at IS NULL`) 조건을 붙인다.
- 성능: 무거운 CPU 작업은 main에서 하지 않는다 (번역본 PDF 만들기는 `render-worker.ts` 작업 스레드). PDF 쪽 그림은 `MAX_CANVAS_PIXELS` 상한, 글자 층은 한 번만 만들고 CSS 변수로 확대.
- 보안: 새 창·외부 이동 금지(http/https만 기본 브라우저), 권한 요청 거절(클립보드 쓰기만 허용), CSP 유지.
- Claude API 키는 main의 `settings-store.ts`에서 safeStorage로 암호화 저장하고, 화면(renderer)으로 절대 보내지 않는다. API 호출은 `main/modules/ask.ts`에서만 한다.
- Claude 연결은 두 가지: Claude Code(구독, 기본) / API 키. Claude Code는 셸 없이 인자 배열로 실행하고, 도구·MCP·설정 파일을 끄고(`--tools ""` 등), `cleanEnv()`로 CLAUDE_*/ANTHROPIC_* 환경 변수를 넘기지 않는다.
  - 질문: `main/claude-session.ts`가 논문별 세션을 이어 쓴다(stream-json, `--resume`). 세션 ID는 `claude_sessions` 테이블.
  - 용어집·번역·컬렉션 추천(`modules/suggest.ts`, Haiku): `main/claude-complete.ts`의 한 번 호출. 시험에서는 `PAPER_READER_FAKE_CLAUDE=1`로 가짜 답.
  - 사용량은 `usage-store.ts`의 `recordUsage`로 모두 기록한다 (종류: ask/glossary/translate/suggest/compare/highlight).
- 3단계 번역: 화면 `translate-extract.ts`(블록·문장·위치 추출, 표는 세로 빈 띠로 칸을 나눠 칸 단위 블록 `cell`) → main `modules/translate.ts`(용어집·쪽 단위 번역, 쪽별 저장) → `translate-render.ts`(pdf-lib로 원본 위에 덮어 그리기, 한글 글꼴은 Windows 맑은 고딕). 문장 위치(`SentenceLink`)로 원문·번역 주석을 `link_id`로 묶는다.
  - 추출 방식을 바꾸면 `shared/translation.ts`의 `EXTRACT_VERSION`을 올린다. 예전 판 번역본은 번역 창에서 다시 번역을 권하고, 글이 같은 문장은 예전 번역을 다시 쓴다(`upgradeTranslation`).
- 창 안 입력 칸의 Enter: `<form method="dialog">` 기본은 "첫 번째 버튼"(이 앱에선 취소)이라 `ui.ts`의 `installDialogEnterKey`가 막는다. Enter로 확인하게 할 창은 form에 `data-enter="primary"`를 붙인다.
- sql.js `export()`는 `PRAGMA foreign_keys`를 끈다. 저장은 반드시 `Db.exportBytes()`로 (다시 켬). ON DELETE CASCADE에 기대는 코드가 있다.
- 화면 규칙: 윈도우 기본 alert/confirm은 쓰지 않는다 → `ui.ts`의 `appConfirm`(꼭 답할 것)·`toast`(알림). 읽으면서 보는 창(서지·번역)은 `showSheet`로 오른쪽에 붙여 논문을 가리지 않는다.
- 화면 설정(밝기·글자 크기·색의 뜻·다운로드 지켜보기)은 `setPreference`(settings 테이블)로 저장하고, 화면은 `app:settings-changed`로 반영한다. 어두운 화면은 `html[data-theme=dark]` 변수로.
- 다운로드 폴더 지켜보기: `main/modules/watch.ts` (시험의 임시 데이터 폴더에서는 기본으로 꺼짐).
- 앱 아이콘: `build/icon.svg`를 고친 뒤 `node_modules\electron\dist\electron.exe tools/make-icon.cjs`로 `icon.ico`·`icon.png`를 다시 만든다.
- Windows Git Bash의 heredoc 안 Python 문자열에서 역슬래시 이스케이프(줄바꿈 등)가 깨질 수 있다. 이스케이프가 든 코드는 Edit/Write 도구로 넣는다.
- **MD를 만드는 때**: ① 서지 창 [적용] 뒤 이름 변경·이동까지 끝나면(bus `paper:applied`) PDF 옆에, ② 켤 때 적용한 문서(`papers.confirmed`) 중 빠진 것, ③ 꼭 필요할 때(bus `markdown:need`, 여러 논문 질문) 고른 문서만. 적용 전 문서의 MD는 PDF 옆이 아니라 앱 데이터 폴더에 둔다. 새로 들어온 문서는 MD 없이 언어만 판별한다(`saveLanguage`). "아직 안 만듦"은 오류로 보이지 않게 한다.
- 문서 MD(여러 논문 비교 기능의 재료, 논문·일반 문서 모두): 화면 `modules/markdown.ts`가 백그라운드로 `translate-extract.ts`의 `extractLayout` → `md-build.ts`(쪽 표시 `<!-- p.N -->`, 절 제목, 머리말 제거, 2단 읽기 순서, 표) → main `modules/markdown.ts`가 PDF 옆 `이름.md`에 쓴다(못 쓰면 앱 데이터 `markdown\문서ID.md`). 변환 방식을 바꾸면 `shared/markdown.ts`의 `MD_VERSION`을 올린다(켤 때 다시 만듦).
- 여러 논문 질문(논문별 답 표, Elicit 방식): main `modules/compare.ts`(칸 = 논문 × 질문마다 따로 호출, 재료는 문서 MD에서 참고문헌 뺀 것, JSON {found, answer, pages, quote}), 화면 `modules/compare.ts`(라이브러리 `#lib-compare`·우클릭 → `compare:open`). 표는 `compare_*` 테이블에 저장. 시험은 가짜 Claude(`<question>`이 든 프롬프트에 가짜 답).
- 이동 기록(뒤로·앞으로): `modules/history.ts`. "뛰어서 이동"하는 코드는 이동 직전에 bus `nav:record`를 보낸다(일반 스크롤은 기록 안 함). 패널(질문 표·메모 모음)에서 문서로 갈 때는 문서를 연 뒤에 패널을 닫는다 (열기가 남기는 기록과 같은 자리로 묶이게).
- 본문에서 찾기(Ctrl+F): 계산은 `renderer/textfind.ts`(화면과 무관, 조각 목록 → 찾은 범위), 막대·표시·이동은 `modules/find.ts`. 정확한 위치는 `PageView.textDivs`(getTextContent의 items와 같은 순서)로 구한다. 번역본에 덮인 원문 판단은 `isCovered` 하나만 쓴다.
- 사용자가 앱을 켜 둔 동안에는 `dist`를 다시 만들지 않는다: `PAPER_READER_DIST=<임시>/dist`로 빌드하고 `<임시>`에 package.json을 복사한 뒤 `PAPER_READER_APP_DIR=<임시>`로 시험한다 (지금은 find·print·translation-tag·doc-switch·tr-run·close·table·folder·markdown·compare·delete·lock·nav·ux·highlight-ko·zoom-undo·fit·select·collection-menu·translate-queue·hidden-analysis 시험만 지원).
- 인쇄(Ctrl+P): 화면 `modules/print.ts`가 PDF 원본을 쪽마다 인쇄 해상도로 새로 그려(`intent: 'print'`, 캔버스에 `alpha: false` 금지) main `modules/print.ts`에 넘기고, 숨은 창에서 `webContents.print`로 Windows 인쇄 창을 연다. 시험에서는 절대 실제 인쇄를 하지 않는다: 시험용 데이터 폴더면 코드가 막고, `PAPER_READER_FAKE_PRINT=<폴더>`면 같은 배치를 PDF로 뽑는다.
- 번역 여부 표시: 언어는 `shared/language.ts`(문서 MD 전체의 한글 비율, `documents.lang`에 한 번 저장), 번역의 실제 상태는 `main/translation-state.ts`의 `listTranslations`(쪽 수·번역본 파일까지 확인) 하나만 쓴다. 켤 때 `resetInterrupted`가 중간에 끊긴 번역을 '멈춤'으로 바로잡는다.
- 문서를 바꿔도 섞이지 않게: `showSheet` 창은 떠 있는 채로 다른 문서를 열 수 있고, 기다린 결과는 늦게 온다. 그래서
  - 창은 띄울 때의 문서 ID에 묶고(`dlgDoc`), 버튼은 "지금 연 문서"(`ctx.currentDoc()`)가 아니라 그 문서에 적용한다. 다른 문서를 열면 창을 닫는다. `close` 이벤트는 늦게 오므로 새 창의 것을 지우지 않게 한다.
  - `await` 뒤에 화면 상태를 바꾸기 전에는 아직 그 문서인지 다시 본다. main도 시작할 수 있는 상태인지 따로 확인한다(빈 번역을 완료로 기록하지 않는다).
  - 오래 걸리는 읽기는 화면의 `viewer.pdf`(다른 문서를 열면 닫힘)가 아니라 `pdf-copy.ts`의 `openPdfCopy`로 하고, 끝나면 `destroy()`한다. 실패는 파일 이름과 이유(`reasonOf`)를 toast로 알린다.
- Windows 알림은 `main/notify.ts`의 `notify()`만 쓴다(시험에서는 띄우지 않고 `globalThis.testNotifications`에 기록).
- 폴더 컬렉션: main `modules/folders.ts`(맞추기·확인), `folder-scan.ts`(읽기·해시), `folder-links.ts`(연결 기록), 화면 `modules/folders.ts`(확인 창·알림·뒤에서 논문 판정). 표는 `collection_folders`, `collection_folder_files`.
  - PDF는 읽기만 하고, 빼는 것은 그 컬렉션에서만. 폴더·하위 폴더를 못 읽었거나 한꺼번에 비어 보이면 빼지 않는다. 쓰는 중이거나 잠긴 파일이 있으면 빼기를 미룬다(이름만 바뀐 것일 수 있음).
  - `fs.watch`를 쓰지 않는다: 폴더를 열어 두면 Windows에서 상위 폴더의 이름을 바꿀 수 없다. 폴더 수정 시각을 5초마다 보고, 약 1분마다 전부 맞춘다.
  - 폴더 컬렉션에는 손으로 넣을 수 없고(`addToCollection`이 오류), 폴더에 파일이 있는 문서는 뺄 수 없다(`removeFromCollection`의 `kept`).
- 라이브러리에서 고를 때 나타나는 버튼이 목록을 밀지 않게 한다(`.lib-bar-row.main`은 한 줄 고정). 밀리면 더블클릭의 두 번째 클릭이 빗나가 논문이 안 열린다.
- 하이라이트 번역: main `modules/highlight-translate.ts`, 화면 `modules/highlight-ko.ts`(annotations와는 bus `highlight:*`·`selection:translate`로 연결). 드래그가 아니라 색을 골라 칠할 때 번역한다(설정 `highlightTranslate`). `annotations.ko`는 사용자가 쓴 메모와 다른 칸이다.
  - 출처 순서: 전체 번역의 문장(위치로 찾고, 고른 부분을 모두 덮을 때만) → `snippet_translations`(글·분야·용어가 같을 때) → Claude Haiku(규칙은 `TRANSLATE_SYSTEM`을 함께 씀, 앞뒤 글은 문맥). 앞의 둘은 Claude를 부르지 않는다. 하고 있는 같은 요청은 함께 기다린다.
  - 결과는 문서·ID·글이 그대로인 하이라이트에만 붙인다. 번역은 만든 뒤에 붙으므로 실행 취소는 지우기 직전의 `ko`를 적어 둔다.
  - 가짜 Claude는 보낸 글을 `globalThis.testPrompts`에 남긴다. 가짜 번역문은 서로 같으므로 시험에서는 글만 비교하지 말고 ID·연결도 확인한다.
- 두 보기(`#viewer`, `#viewer-ko`)의 `.page`는 pdf.js 기본 테두리(투명 9px)를 없앤다. 남아 있으면 글자 위치가 어긋나 번역본과 원문이 이어지지 않는다.
- 우클릭 메뉴와 하위 메뉴는 `library.ts`의 `placeMenu`로 실제 크기를 재서 창 안에 놓는다(CSS의 `60vh` 같은 고정 비율만으로는 창 밖으로 잘리고 스크롤도 생기지 않는다). 글자 크기 설정(`zoom`)도 함께 계산한다. 새 컬렉션은 목록 맨 끝에 놓이므로 만든 뒤 보이게 스크롤한다. 시험은 목록에 있는지가 아니라 `elementFromPoint`로 정말 보이고 누를 수 있는지 확인한다.
- 번역 줄: main `translation-queue.ts`가 맡긴 번역(`translation_jobs`)을 한 번에 한 편씩 분석 → 용어집 → 쪽 번역 → 번역본까지 잇는다(`modules/translate.ts`의 `runJob`). 화면은 `queueTranslation`으로 맡기고 상태를 보여 주기만 한다. 작업 목록은 화면 `modules/translate-jobs.ts`(`#btn-jobs`).
  - 용어집에서 멈추는 것은 `reviewFirst`(기본 꺼짐)일 때만. 앱을 다시 켜면 줄에 남은 것은 저절로 이어서 하고, 사용자가 멈춘 것은 하지 않는다.
  - 오류는 `holdKindOf`로 가른다: 한도(30분마다 하루)·네트워크(1·3·10분 뒤, 그 뒤 30분마다)는 줄 전체가 기다렸다가 저절로 다시, 로그인·모델 같은 것은 눌러야 다시, 그 밖은 그 논문만 실패하고 다음으로. 기다리면 풀리는 오류에서 쪽을 끝난 것으로 저장하지 않는다. 답이 8분 동안 전혀 없으면 끊고 다시 한다.
  - 본문 분석은 화면에 계산만 맡긴다(`page-analysis.ts`). 창을 숨기면(최소화) `requestAnimationFrame`이 멈춰 pdf.js의 그리기도 멈추므로, 분석하는 동안 `setBackgroundThrottling(false)`로 둔다. Playwright로 켠 창은 늘 활성 상태로 흉내 내져 이 문제가 드러나지 않는다 → `hidden-analysis-test.js`처럼 Playwright 없이, 고치기 전 동작과 견주어 시험한다.
  - 끄기 전 확인은 `quit-guard.ts`(시험에서는 `PAPER_READER_ASK_QUIT=1`일 때만).

## 로드맵
1. (완료 v0.1.0) 리더, 하이라이트·메모, 모아보기
2. (구현 v0.2.0) 논문 감지 → 논문 모드, `제1저자(연도)_제목.pdf` 이름 변경, 논문 폴더 이동, 컬렉션(라이브러리), Claude 질문 패널
3. (구현 중 v0.3.0) `(KO)` 번역본: 레이아웃 유지, 용어집, 원문·번역 나란히 보기, 양쪽 연결 하이라이트·메모
   - 다음: 그림 속 이미지 글자(OCR) 번역, Noto Sans KR 같은 OFL 글꼴 포함
