import type { DocLanguage } from './language';
import type { GlossaryEntry, OpenedTranslation, TPage, TranslationBrief, TranslationFailure, TranslationInfo, TranslationJobOptions, TranslationJobs } from './translation';
import type { CollectionFolder, CollectionFolderEvent, FolderPreview } from './folders';
import type { DocLanguage as Lang } from './language';
import type { MarkdownResult, MarkdownSource, MarkdownState, MarkdownSummary } from './markdown';
import type { PrintInfo, PrintOptions, PrintResult, PrintSheet, PrintSide } from './print';
import type { CompareDetail, CompareEstimate, CompareEvent, CompareQuestion, CompareSession } from './compare';

// main과 renderer가 함께 쓰는 데이터 형태.
// 기능을 추가할 때는 여기에 타입을 먼저 정의한다.

export interface DocumentRecord {
  /** 파일 내용의 SHA-256. 파일 이름을 바꾸거나 옮겨도 같은 문서로 인식된다. */
  id: string;
  path: string;
  fileName: string;
  addedAt: string;
  lastOpenedAt: string;
  /** 중요 표시 (★) */
  starred: boolean;
  /** 읽기 상태: '' 안 읽음, reading 읽는 중, done 다 읽음 */
  readStatus: ReadStatus;
  /** 마지막으로 본 쪽 (0이면 아직 안 봄) / 전체 쪽 수 */
  lastPage: number;
  pageCount: number;
}

export type ReadStatus = '' | 'reading' | 'done';

/** 페이지 크기 대비 비율(0~1)로 저장한 사각형. 확대 배율과 무관하다. */
export interface NormRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type AnnotationKind = 'highlight' | 'note';

export interface Annotation {
  id: string;
  docId: string;
  /** 1부터 시작하는 페이지 번호 */
  page: number;
  kind: AnnotationKind;
  color: string;
  /** 하이라이트한 원문 */
  text: string;
  /** 메모 내용 (하이라이트만 있으면 빈 문자열) */
  note: string;
  rects: NormRect[];
  createdAt: string;
  updatedAt: string;
  /** 원문(orig) 또는 번역본(ko) 위의 표시. 예전 주석은 orig */
  side?: AnnotationSide;
  /** 원문·번역 양쪽에 함께 만든 주석 묶음. 색·메모·삭제가 함께 바뀐다 */
  linkId?: string | null;
  /** 원문 하이라이트의 한국어 번역 (사용자가 쓴 메모와 다름). 없으면 '' */
  ko?: string;
}

/** 이보다 긴 글은 저장된 번역이 없으면 자동으로 번역하지 않고, 눌러야 번역한다 (한 쪽쯤) */
export const AUTO_TRANSLATE_MAX = 3000;
/** 글을 고르기만 했을 때(칠하기 전) 저절로 번역하는 최대 길이 (한 문단쯤). 넘으면 눌러야 번역한다 */
export const DRAG_TRANSLATE_MAX = 1000;

/** 번역할 글과 그 위치 */
export interface SnippetPart {
  page: number;
  text: string;
  rects: NormRect[];
}
export interface SnippetRequest extends SnippetPart {
  docId: string;
  /** 앞뒤 문맥 (뜻을 파악하는 데만 쓴다) */
  before: string;
  after: string;
  /** 결과를 붙일 하이라이트. 그사이 지웠으면 붙이지 않는다 */
  annotationId?: string;
  /** false면 저장된 번역과 이미 하고 있는 번역만 쓴다 (없으면 null) */
  allowClaude: boolean;
  /** 'drag': 글을 고르기만 했을 때의 번역 (사용량을 따로 센다) */
  purpose?: 'drag';
}
/** 본문 분석을 맡김 (main → 화면) */
export interface AnalyzeRequest {
  id: number;
  docId: string;
  excludeRefs: boolean;
}
export type AnalyzeReport =
  | { id: number; type: 'progress'; page: number; total: number }
  | { id: number; type: 'done'; pages: TPage[] }
  | { id: number; type: 'error'; error: string };

export interface SnippetResult {
  ko: string;
  /** saved: 전체 번역의 문장, cache: 전에 옮긴 같은 글, claude: 이번에 옮김 */
  source: 'saved' | 'cache' | 'claude';
}

export type AnnotationSide = 'orig' | 'ko';

export type NewAnnotation = Omit<Annotation, 'id' | 'createdAt' | 'updatedAt'>;
export type AnnotationPatch = Partial<Pick<Annotation, 'color' | 'note' | 'kind'>>;

export interface AnnotationWithDoc extends Annotation {
  fileName: string;
  path: string;
}

export interface OpenedFile {
  doc: DocumentRecord;
  data: Uint8Array;
  /**
   * 내용이 똑같은 파일이 이미 라이브러리에 다른 위치로 있었음 (새로 저장하지 않고 기존 항목을 연다).
   * path: 기존 항목의 파일 위치 (새로 연 파일은 그대로 둔다)
   */
  alreadyIn?: { path: string };
}

/** 이미 라이브러리에 있는 같은 논문 후보 */
export interface DuplicateMatch {
  docId: string;
  title: string;
  path: string;
  annotationCount: number;
  noteCount: number;
  /** doi: DOI가 같음, title: 정규화한 제목·제1저자·연도가 같음 */
  level: 'doi' | 'title';
}

// ---- 논문 요약·내 연구 메모 ----

/** 요약 항목 (서지 창 오른쪽) */
export type SummaryField = 'background' | 'theory' | 'method' | 'procedure' | 'surprise';
export const SUMMARY_FIELDS: Array<{ key: SummaryField; label: string; list: boolean }> = [
  { key: 'background', label: '연구배경', list: false },
  { key: 'theory', label: '이론적 배경', list: true },
  { key: 'method', label: '연구방법', list: true },
  { key: 'procedure', label: '연구절차', list: true },
  { key: 'surprise', label: '의외의 결과', list: false },
];

export interface PaperSummary {
  docId: string;
  /** 연구배경 (한 줄) */
  background: string;
  /** 이론적 배경 (키워드) */
  theory: string[];
  /** 연구방법 (키워드) */
  method: string[];
  /** 연구절차 (차례대로) */
  procedure: string[];
  /** 의외의 결과 (없으면 '없음') */
  surprise: string;
  /** 항목별 근거 쪽 */
  pages: Partial<Record<SummaryField, number[]>>;
  /** AI 제안: 이 연구의 의의 (메모에 저절로 들어가지 않는다) */
  significance: string;
  /** AI 제안: 내 연구와 이어지는 지점 (내 연구 주제를 적어 두었을 때만) */
  connection: string;
  /** 내 연구 메모 (틀 없이 자유롭게) */
  memo: string;
  /** 사용자가 직접 고친 항목: 다시 만들어도 덮어쓰지 않는다 */
  edited: SummaryField[];
  /** none: 아직 안 만듦, ok: 만듦, error: 실패 */
  status: 'none' | 'ok' | 'error';
  error: string;
  updatedAt: string;
}
export type SummaryPatch = Partial<Pick<PaperSummary, SummaryField | 'memo'>>;

// ---- 하루 한 번 중복 점검 ----

export interface CheckCollection {
  id: string;
  /** 상위 컬렉션까지 붙인 이름 */
  name: string;
  count: number;
  /** PC 폴더와 연결된 컬렉션 (합칠 수 없음) */
  folder: boolean;
}
export type CheckIssue =
  | { key: string; kind: 'name' | 'overlap'; a: CheckCollection; b: CheckCollection; shared: number }
  | { key: string; kind: 'paper'; level: 'doi' | 'title'; docs: Array<{ docId: string; title: string; fileName: string }> };
export interface CollectionCheck {
  /** 이번에 점검했는지 (하루가 안 지났거나 꺼 두었으면 false) */
  ran: boolean;
  issues: CheckIssue[];
}

/** 라이브러리 안의 중복 의심 묶음 */
export interface DuplicateGroup {
  level: 'doi' | 'title';
  docIds: string[];
}

// ---- 논문 (2단계) ----

export interface Author {
  /** 성 (한국 저자는 이름 전체를 여기에 둘 수 있다) */
  family: string;
  given: string;
}

/** 문서를 열 때 화면에서 PDF로부터 읽어 main에 넘기는 정보 */
export interface PaperProbe {
  numPages: number;
  info: { title?: string; author?: string; subject?: string; keywords?: string };
  /** 앞 3쪽 본문 */
  headText: string;
  /** 마지막 2쪽 본문 (참고문헌 확인용) */
  tailText: string;
  /** 1쪽에서 가장 큰 글씨 줄 (제목 후보) */
  largestText: string;
}

/** 이 문서에 대해 "다시 묻지 않기"를 골랐는지 등 */
export type PromptState = '' | 'later' | 'never' | 'done';

/** 학술지 등재 구분 */
export const INDEX_LABELS = ['SSCI', 'SCIE', 'A&HCI', 'ESCI', 'SCOPUS', 'KCI 등재', 'KCI 등재후보', 'DOAJ'] as const;
export type IndexLabel = (typeof INDEX_LABELS)[number];

/** 가져온 등재 목록 파일 */
export interface JournalList {
  id: string;
  /** 이 파일에서 읽은 등재 구분 (예: "SCOPUS", "KCI 등재, KCI 등재후보") */
  labels: string;
  fileName: string;
  count: number;
  importedAt: string;
}

export interface PaperMeta {
  docId: string;
  isPaper: boolean;
  /** 논문 판정 점수 (참고용) */
  score: number;
  doi: string;
  title: string;
  authors: Author[];
  year: number | null;
  journal: string;
  /** 서지를 Crossref에서 가져왔는지 */
  source: 'crossref' | 'pdf' | 'user';
  /** 사용자가 서지를 확인·수정했는지 */
  confirmed: boolean;
  /** 논문 확인 창 (이름 변경·폴더 이동) 응답 상태 */
  promptState: PromptState;
  /** 학술지 ISSN (Crossref에서) */
  issn: string[];
  /** 등재 구분 */
  indexing: IndexLabel[];
  /** auto: 목록으로 자동 판정, manual: 사용자가 직접 정함 */
  indexMode: 'auto' | 'manual';
}

export type PaperPatch = Partial<Pick<PaperMeta, 'isPaper' | 'doi' | 'title' | 'authors' | 'year' | 'journal' | 'confirmed' | 'promptState' | 'issn' | 'indexing' | 'indexMode'>>;

export interface Collection {
  id: string;
  name: string;
  parentId: string | null;
  sort: number;
  /** 연결한 PC 폴더 (폴더 컬렉션이 아니면 null) */
  folder: CollectionFolder | null;
}

export interface LibraryItem {
  doc: DocumentRecord;
  paper: PaperMeta | null;
  collectionIds: string[];
  /** 본문 언어 (아직 모르면 '') */
  language: DocLanguage;
  /** 번역의 실제 상태 (번역이 전혀 없으면 null) */
  translation: TranslationBrief | null;
  /** 하이라이트·메모 개수 */
  annotationCount: number;
  noteCount: number;
  /** 카드 미리보기: 최근 메모 우선, 없으면 하이라이트 (최대 3개) */
  preview: Array<{ text: string; note: string; ko: string; color: string; page: number }>;
  /** 검색용: 이 문서의 하이라이트 원문과 메모 전체 */
  annotationText: string;
  /** 논문 MD 파일 상태 (아직 안 만들었으면 null) */
  markdown: MarkdownState | null;
}

/** 라이브러리에서 삭제한 결과 */
export interface DeleteResult {
  deleted: number;
  /** 휴지통으로 보낸 파일 수 (번역본 포함) */
  trashed: number;
  /** 휴지통으로 못 보낸 파일 이름 (다른 프로그램이 열고 있는 등) */
  failed: string[];
}

/** Claude 연결 방식: Claude Code(사용자 구독) 또는 API 키 */
export type ClaudeProvider = 'cli' | 'api';

export interface AppSettings {
  /** 논문을 모아 두는 폴더 (비어 있으면 아직 안 정함) */
  paperFolder: string;
  /** 질문에 쓰는 Claude 모델 ID */
  claudeModel: string;
  /** API 키가 저장돼 있는지 (키 자체는 화면에 보내지 않는다) */
  hasApiKey: boolean;
  claudeProvider: ClaudeProvider;
  /** 찾은 Claude Code 실행 파일 경로 (없으면 '') */
  cliPath: string;
  /** 내 주 분야 (번역 용어집 기본값) */
  myField: string;
  /** 다운로드 폴더를 지켜보다가 새 PDF를 라이브러리에 넣는다 */
  /** 하이라이트할 때 자동으로 번역 */
  highlightTranslate: boolean;
  /** 글을 고르면 선택 메뉴 아래에 번역을 바로 보여 줌 */
  dragTranslate: boolean;
  watchEnabled: boolean;
  watchFolder: string;
  /** 화면 모양 */
  theme: ThemePref;
  textSize: TextSizePref;
  /** 하이라이트 색의 뜻 (색 → 이름) */
  colorLabels: Record<string, string>;
  /** 첫 실행 안내를 닫았는지 */
  onboardingDone: boolean;
  /** Claude(MCP)가 이 앱에 일을 부탁할 수 있는지 (기본 꺼짐) */
  claudeLink: boolean;
  /** 내 연구 주제 (논문 요약에서 "내 연구와 이어지는 지점"을 제안할 때 참고) */
  myResearch: string;
  /** 논문을 처음 열어 서지 창이 뜰 때 요약을 저절로 만든다 */
  autoSummary: boolean;
  /** 하루 한 번 컬렉션·논문 중복을 점검해 알린다 */
  collectionCheck: boolean;
}

export type ThemePref = 'system' | 'light' | 'dark';
export type TextSizePref = 'small' | 'normal' | 'large';

/** 바꿀 수 있는 화면·편의 설정 (값은 문자열로 저장) */
export type PrefKey = 'highlightTranslate' | 'dragTranslate' | 'watchEnabled' | 'theme' | 'textSize' | 'colorLabels' | 'onboardingDone' | 'claudeLink' | 'myResearch' | 'autoSummary' | 'collectionCheck';

/** 하이라이트 색과 기본 뜻 */
export const HIGHLIGHT_COLORS: Array<{ color: string; label: string }> = [
  { color: '#ffd54f', label: '핵심' },
  { color: '#81c784', label: '방법' },
  { color: '#64b5f6', label: '인용할 것' },
  { color: '#f48fb1', label: '의문' },
];

/** 지켜보는 폴더에 새 PDF가 들어옴 */
export interface DownloadArrived {
  docId: string;
  /** 열 파일 (이미 있던 문서면 기존 항목의 위치) */
  path: string;
  fileName: string;
  /** 내용이 같은 문서가 이미 라이브러리에 있었음 (새로 넣지 않음) */
  duplicate?: boolean;
}

// ---- Claude 연결 (MCP) ----

/** Claude가 한 변경 하나 */
export interface ClaudeChange {
  id: string;
  at: string;
  summary: string;
  docIds: string[];
  /** 되돌릴 수 있는지 (번역 시작·파일 이름 바꾸기 등은 기록만 한다) */
  undoable: boolean;
  undone: boolean;
}

/** Claude가 바꾸거나(change) 그것을 되돌려서(null) 이 문서들이 바뀜 */
export interface ClaudeChanged {
  change: ClaudeChange | null;
  docIds: string[];
}

/** main이 화면에 부탁하는 일 */
export type RendererTask =
  | { kind: 'open'; docId: string; path: string; page: number | null }
  | { kind: 'locate'; docId: string; page: number; quote: string; occurrence: number | null }
  | { kind: 'confirm'; title: string; message: string; ok: string; expiresMs: number }
  | { kind: 'link-folder'; collectionId: string | null }
  | { kind: 'markdown'; docIds: string[] };

export interface RendererTaskResult {
  id: string;
  value?: unknown;
  error?: string;
}

// ---- Claude 질문 ----

export interface ChatMessage {
  id: string;
  docId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  /** 답변에 쓴 토큰 (기록이 있을 때만) */
  usage?: TokenUsage;
}

// ---- 사용량 ----

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** API 정가로 환산한 비용 (구독이면 참고값) */
  costUsd: number;
}

export type UsageKind = 'ask' | 'glossary' | 'translate' | 'suggest' | 'compare' | 'highlight' | 'drag' | 'summary';

/** 초록으로 고른 컬렉션 추천 */
export interface CollectionSuggestion {
  picks: Array<{ collectionId: string; name: string; reason: string }>;
  /** 어울리는 기존 컬렉션이 없을 때 새로 만들 이름 (없으면 빈 문자열) */
  newName: string;
  newReason: string;
  error?: string;
}

export interface UsageTotal extends TokenUsage {
  count: number;
}

export interface UsageSummary {
  today: UsageTotal;
  week: UsageTotal;
  month: UsageTotal;
  byDoc: Array<UsageTotal & { docId: string; title: string }>;
  byKind: Array<UsageTotal & { kind: UsageKind }>;
}

export interface AskRequest {
  requestId: string;
  docId: string;
  question: string;
  /** 선택한 문장에서 시작한 질문이면 그 문장과 쪽 */
  quote?: { text: string; page: number };
  /** [p.N] 표시가 붙은 논문 본문 */
  paperText: string;
  /** 본문이 너무 길어 잘랐으면 보낸 마지막 쪽 */
  truncatedAtPage?: number;
}

export type AskEvent =
  | { requestId: string; type: 'delta'; text: string }
  | { requestId: string; type: 'done'; message: ChatMessage }
  | { requestId: string; type: 'error'; error: string; action?: AskErrorAction; detail?: string };

/** 오류 안내에 붙일 버튼: 설정 열기, 결제 페이지 열기 */
/** update: Claude Code 업데이트 + 모델 낮추기, model: 모델 낮추기 */
export type AskErrorAction = 'settings' | 'billing' | 'login' | 'update' | 'model';

export interface CliUpdateResult {
  ok: boolean;
  version: string;
  /** 실패 시 원문 */
  detail?: string;
}

/** Claude Code 로그인 상태 */
export type CliLoginState = 'in' | 'out' | 'unknown';

/** renderer에서 window.api로 부르는 함수 목록 (preload가 구현) */
export interface Api {
  openFileDialog(): Promise<string | null>;
  openPath(path: string): Promise<OpenedFile>;
  /** PDF 내용만 읽는다 (문서를 연 것으로 치지 않음). 화면과 따로 여는 사본용 */
  readDocument(docId: string): Promise<Uint8Array>;
  getInitialPath(): Promise<string | null>;
  onOpenPath(cb: (path: string) => void): void;
  onDownloadArrived(cb: (e: DownloadArrived) => void): void;
  onCollectionFolderEvent(cb: (e: CollectionFolderEvent) => void): void;
  /** 읽던 자리 저장 (쪽, 전체 쪽 수). 안 읽은 문서는 읽는 중이 된다 */
  setReadingPosition(docId: string, page: number, pageCount: number): Promise<void>;
  setReadStatus(docIds: string[], status: ReadStatus): Promise<void>;
  getPathForFile(file: File): string;
  recentDocuments(limit: number): Promise<DocumentRecord[]>;
  listAnnotations(docId: string): Promise<Annotation[]>;
  listAllAnnotations(): Promise<AnnotationWithDoc[]>;
  addAnnotation(a: NewAnnotation): Promise<Annotation>;
  /** 고른 글을 한국어로. 저장된 번역이 있으면 Claude를 부르지 않는다 */
  translateSnippet(req: SnippetRequest): Promise<SnippetResult | null>;
  /** 저장된 문서 언어 ('' 아직 모름) */
  documentLanguage(docId: string): Promise<Lang>;
  updateAnnotation(id: string, patch: AnnotationPatch): Promise<Annotation>;
  deleteAnnotation(id: string): Promise<void>;

  // 논문
  getPaper(docId: string): Promise<PaperMeta | null>;
  /** 문서 내용을 보고 논문인지 판정, 서지 추출 (DOI가 있으면 Crossref 조회). 이미 판정했으면 저장된 값 */
  detectPaper(docId: string, probe: PaperProbe): Promise<PaperMeta>;
  updatePaper(docId: string, patch: PaperPatch): Promise<PaperMeta>;
  /** DOI로 Crossref에서 서지를 다시 가져온다 (저장하지 않고 돌려만 준다) */
  lookupDoi(doi: string): Promise<Partial<PaperMeta> | null>;
  /** 서지를 처음부터 다시 찾는다 (저장하지 않음) */
  refindPaper(docId: string, probe: PaperProbe): Promise<Partial<PaperMeta> | null>;
  /** 논문 제목·초록·주제어를 보고 기존 컬렉션 중 어울리는 곳을 Claude가 추천 */
  suggestCollections(docId: string, info: { title: string; abstract: string; keywords: string }): Promise<CollectionSuggestion>;
  /** 파일 이름 변경. 같은 이름이 있으면 번호를 붙인다. */
  renameDocument(docId: string, fileName: string): Promise<DocumentRecord>;
  /** 논문 폴더로 이동. 폴더가 안 정해졌으면 고르는 창을 띄운다. 취소하면 null */
  moveToPaperFolder(docId: string): Promise<DocumentRecord | null>;

  // 라이브러리·컬렉션
  listLibrary(): Promise<LibraryItem[]>;
  listCollections(): Promise<Collection[]>;
  createCollection(name: string, parentId: string | null): Promise<Collection>;
  renameCollection(id: string, name: string): Promise<void>;
  /** 하위 컬렉션도 함께 지운다. 논문 파일은 지우지 않는다. */
  deleteCollection(id: string): Promise<void>;
  addToCollection(collectionId: string, docIds: string[]): Promise<void>;
  /** kept: 연결된 폴더에 파일이 있어 빼지 않은 수 (폴더 컬렉션) */
  removeFromCollection(collectionId: string, docIds: string[]): Promise<{ kept: number }>;
  /** 폴더 고르기 창을 띄우고 안의 PDF를 센다 (아직 연결하지 않음). collectionId가 null이면 새 컬렉션용. 취소하면 null */
  pickCollectionFolder(collectionId: string | null): Promise<FolderPreview | null>;
  /** 컬렉션에 폴더를 연결하고(이미 있으면 바꾸고) 뒤에서 읽기 시작한다. null이면 폴더 이름으로 새 컬렉션을 만든다 */
  linkCollectionFolder(collectionId: string | null, path: string, includeSub: boolean): Promise<Collection>;
  unlinkCollectionFolder(collectionId: string): Promise<void>;
  /** applyEmpty: 한꺼번에 비어 보여 멈춰 둔 것을 정말 비운 것으로 보고 뺀다 */
  rescanCollectionFolder(collectionId: string, applyEmpty: boolean): Promise<void>;
  openCollectionFolder(collectionId: string): Promise<void>;
  /** 폴더에서 들어왔고 아직 논문인지 판정하지 않은 문서 */
  undetectedFolderDocs(): Promise<string[]>;
  /** 기록된 위치에 PDF가 없는 문서 */
  missingDocuments(): Promise<string[]>;
  /**
   * 라이브러리에서 삭제. 하이라이트·메모·대화·번역 기록은 남겨 두고 목록에서만 숨긴다 (restoreDocuments로 되살림,
   * 같은 PDF를 다시 넣어도 되살아남). trashFiles면 PDF와 번역본 파일을 Windows 휴지통으로 보낸다 (영구 삭제 아님).
   */
  deleteDocuments(docIds: string[], opts: { trashFiles: boolean }): Promise<DeleteResult>;
  restoreDocuments(docIds: string[]): Promise<void>;

  // 여러 논문에 같은 질문 (논문별 답 표)
  compareCreate(docIds: string[], title: string): Promise<CompareSession>;
  compareList(): Promise<CompareSession[]>;
  compareGet(sessionId: string): Promise<CompareDetail>;
  compareAddQuestion(sessionId: string, question: string): Promise<CompareQuestion>;
  compareRemoveQuestion(questionId: string): Promise<void>;
  compareSetDocs(sessionId: string, docIds: string[]): Promise<void>;
  compareRename(sessionId: string, title: string): Promise<void>;
  compareDelete(sessionId: string): Promise<void>;
  /** 아직 답이 없는 칸(또는 고른 칸)을 묻기 전 예상 */
  compareEstimate(sessionId: string, cells?: Array<{ questionId: string; docId: string }>): Promise<CompareEstimate>;
  /** 칸마다 따로 묻는다 (뒤에서, 진행은 onCompareEvent). cells를 안 주면 답이 없는 칸 전부 */
  compareRun(sessionId: string, cells?: Array<{ questionId: string; docId: string }>): Promise<void>;
  compareCancel(sessionId: string): Promise<void>;
  /** 표를 CSV 파일로 저장 (저장 창). 취소하면 null */
  compareExportCsv(sessionId: string): Promise<string | null>;
  onCompareEvent(cb: (e: CompareEvent) => void): void;

  // 인쇄
  printInfo(docId: string): Promise<PrintInfo>;
  /** 인쇄할 PDF 내용 (원문 또는 번역본) */
  printSource(docId: string, side: PrintSide): Promise<Uint8Array>;
  /** 인쇄 준비 시작. 작업 ID를 돌려준다 */
  printBegin(): Promise<string>;
  /** 인쇄용으로 그린 쪽을 차례로 넘긴다 */
  printAddSheet(jobId: string, sheet: PrintSheet): Promise<void>;
  /** Windows 인쇄 창을 연다. 인쇄 창이 닫히면 결과를 돌려주고 임시 파일을 지운다 */
  printRun(jobId: string, opts: PrintOptions): Promise<PrintResult>;
  /** 준비하던 인쇄를 그만두고 임시 파일을 지운다 */
  printAbort(jobId: string): Promise<void>;

  // 같은 논문 중복
  /** 이 문서와 같은 논문으로 보이는 기존 항목 (bib을 주면 저장 전 서지로 판단) */
  findDuplicates(docId: string, bib?: { doi: string; title: string; authors: Author[]; year: number | null }): Promise<DuplicateMatch[]>;
  /** 라이브러리 안의 중복 의심 묶음 ("다른 논문임"으로 표시한 쌍은 빼고) */
  duplicateGroups(): Promise<DuplicateGroup[]>;
  /** 서로 다른 논문이라고 표시 (다시 중복으로 묻지 않음) */
  dismissDuplicate(docIds: string[]): Promise<void>;

  // 논문 요약·내 연구 메모
  getSummary(docId: string): Promise<PaperSummary>;
  /** 사용자가 고친 요약 항목·메모 저장 (고친 항목은 다시 만들어도 덮어쓰지 않는다) */
  saveSummary(docId: string, patch: SummaryPatch): Promise<PaperSummary>;
  /** Claude로 요약을 만든다. 본문은 문서 MD가 있으면 그것을, 없으면 text([p.N] 표시가 든 PDF 글)를 쓴다 */
  generateSummary(docId: string, text: string): Promise<PaperSummary>;

  // 하루 한 번 중복 점검
  /** force가 아니면 하루에 한 번만 실제로 점검한다 */
  runCollectionCheck(force: boolean): Promise<CollectionCheck>;
  /** 이 항목은 다시 알리지 않는다 (컬렉션 쌍) */
  dismissCollectionCheck(key: string): Promise<void>;
  /** from의 문서·하위 컬렉션을 into로 옮기고 from을 지운다 */
  mergeCollections(fromId: string, intoId: string): Promise<void>;

  // 문서 → Markdown (쪽·절을 살린 글 파일. 여러 논문 비교용 재료)
  /** MD를 (다시) 만들어야 하는 논문 */
  markdownPending(docIds?: string[]): Promise<string[]>;
  /** 언어를 아직 모르고 MD도 만들지 않을 문서 */
  languagePending(): Promise<string[]>;
  saveLanguage(docId: string, lang: Lang): Promise<void>;
  /** 변환할 PDF 내용과 서지 */
  markdownSource(docId: string): Promise<MarkdownSource>;
  /** 화면에서 만든 MD를 PDF 옆에 쓴다 (글자 없음·실패도 기록) */
  saveMarkdown(docId: string, res: MarkdownResult): Promise<MarkdownState | null>;
  /** PDF 이름·위치가 바뀌었으면 MD도 따라 옮긴다 */
  followMarkdown(docId: string): Promise<MarkdownState | null>;
  markdownSummary(): Promise<MarkdownSummary>;
  /** 기록된 위치에 파일이 없으면 같은 내용의 파일을 가까운 곳에서 찾아 위치를 고친다 (못 찾으면 null) */
  relocateDocument(docId: string): Promise<DocumentRecord | null>;
  /** 탐색기에서 파일 위치 열기 */
  revealDocument(docId: string): Promise<void>;
  /** 중요 표시(★) 켜기·끄기 */
  setStarred(docIds: string[], starred: boolean): Promise<void>;

  // 설정
  getSettings(): Promise<AppSettings>;
  setClaudeModel(model: string): Promise<AppSettings>;
  setClaudeProvider(provider: ClaudeProvider): Promise<AppSettings>;
  /** 번역 용어집의 기본 분야 */
  setMyField(field: string): Promise<AppSettings>;
  /** 등재 목록 파일 (Scopus·WoS·KCI) */
  listJournalLists(): Promise<JournalList[]>;
  /** 파일 고르는 창을 띄워 목록을 가져온다. 취소하면 null */
  importJournalList(label: IndexLabel | 'auto'): Promise<JournalList | null>;
  deleteJournalList(id: string): Promise<void>;
  /** Claude Code 로그인 상태 확인 (몇 초 걸린다) */
  cliLoginState(): Promise<CliLoginState>;
  /** 로그인 창을 열고, 창이 닫히면 상태를 다시 확인해 돌려준다 */
  cliLogin(): Promise<CliLoginState>;
  /** Claude Code 버전 (못 찾으면 '') */
  cliVersion(): Promise<string>;
  /** claude update 실행 */
  cliUpdate(): Promise<CliUpdateResult>;
  choosePaperFolder(): Promise<AppSettings>;
  chooseWatchFolder(): Promise<AppSettings>;
  setPreference(key: PrefKey, value: string): Promise<AppSettings>;
  /** 키는 main에서 암호화해 저장한다. 화면으로 다시 돌려주지 않는다. */
  setApiKey(key: string): Promise<AppSettings>;
  clearApiKey(): Promise<AppSettings>;

  // Claude 질문
  chatHistory(docId: string): Promise<ChatMessage[]>;
  /** 이 논문의 누적 사용량 */
  docUsage(docId: string): Promise<UsageTotal>;
  /** 기간·논문·종류별 사용량 */
  usageSummary(): Promise<UsageSummary>;

  // 3단계: 논문 번역
  translationInfo(docId: string): Promise<TranslationInfo>;
  /** 용어집을 확정하고 번역 시작 (이미 번역한 쪽은 건너뜀). 진행은 onTranslationEvent로 */
  startTranslation(docId: string, glossary: GlossaryEntry[], field: string): Promise<void>;
  cancelTranslation(docId: string): Promise<void>;
  /** 지금 보고 있는 쪽을 알려 그 쪽부터 번역하게 한다 */
  focusTranslation(docId: string, page: number): Promise<void>;
  /** 번역본 PDF와 문장 위치 */
  /** 번역을 맡긴다: 한 편씩 차례로, 분석부터 번역본까지 이어서 한다 (reviewFirst면 용어집까지) */
  queueTranslation(docIds: string[], options: TranslationJobOptions): Promise<void>;
  /** 분야를 바꿔 용어집만 다시 만든다 (용어집을 확인하는 중에) */
  regenerateGlossary(docId: string, field: string): Promise<TranslationInfo>;
  /** 맡기기 전의 예상. 아직 분석하지 않았으면 쪽 수로 어림한다 */
  translationEstimate(docId: string, pageCount: number): Promise<TranslationInfo['estimate'] & { rough: boolean }>;
  translationJobs(): Promise<TranslationJobs>;
  moveTranslation(docId: string, by: -1 | 1): Promise<void>;
  /** 기다리지 않고 지금 다시 시도 */
  retryTranslations(): Promise<void>;
  onTranslationJobs(cb: (jobs: TranslationJobs) => void): void;
  onTranslationFailure(cb: (f: TranslationFailure) => void): void;
  /** 화면이 본문 분석을 맡을 준비가 됨. 지난번에 남아 이어서 할 번역의 수를 돌려준다 */
  translationReady(): Promise<number>;
  onAnalyzeRequest(cb: (r: AnalyzeRequest) => void): void;
  reportAnalysis(report: AnalyzeReport): Promise<void>;
  /** 번역 중에 앱을 끄려고 함 → 물어보고 confirmQuit */
  onAskQuit(cb: () => void): void;
  confirmQuit(): Promise<void>;
  onRendererTask(cb: (t: { id: string; task: RendererTask }) => void): void;
  rendererTaskDone(r: RendererTaskResult): Promise<void>;
  /** 화면이 Claude의 부탁을 받을 준비가 됨 */
  claudeLinkReady(): Promise<void>;
  onClaudeChanged(cb: (e: ClaudeChanged) => void): void;
  claudeChanges(): Promise<ClaudeChange[]>;
  /** 되돌리거나(redo=false) 다시 한다. 할 수 없으면 이유, 했으면 '' */
  revertClaudeChange(id: string, redo: boolean): Promise<string>;
  openTranslation(docId: string): Promise<OpenedTranslation | null>;
  /** 번역 기록·번역본 삭제 */
  deleteTranslation(docId: string): Promise<void>;
  onTranslationEvent(cb: (info: TranslationInfo) => void): void;
  clearChat(docId: string): Promise<void>;
  /** 답변은 onAskEvent로 조금씩 온다 */
  ask(req: AskRequest): Promise<void>;
  cancelAsk(requestId: string): Promise<void>;
  onAskEvent(cb: (e: AskEvent) => void): void;
}

/** IPC 채널 이름. 모듈 이름을 앞에 붙인다. */
export const Channels = {
  openFileDialog: 'documents:open-dialog',
  openPath: 'documents:open-path',
  readDocument: 'documents:read',
  getInitialPath: 'documents:initial-path',
  openPathEvent: 'documents:open-path-event',
  setReadingPosition: 'documents:set-reading-position',
  setReadStatus: 'documents:set-read-status',
  recentDocuments: 'documents:recent',
  listAnnotations: 'annotations:list',
  listAllAnnotations: 'annotations:list-all',
  addAnnotation: 'annotations:add',
  translateSnippet: 'highlight:translate',
  documentLanguage: 'highlight:language',
  updateAnnotation: 'annotations:update',
  deleteAnnotation: 'annotations:delete',
  getPaper: 'paper:get',
  detectPaper: 'paper:detect',
  updatePaper: 'paper:update',
  lookupDoi: 'paper:lookup-doi',
  refindPaper: 'paper:refind',
  suggestCollections: 'suggest:collections',
  renameDocument: 'paper:rename',
  moveToPaperFolder: 'paper:move-to-folder',
  listLibrary: 'library:list',
  listCollections: 'library:collections',
  createCollection: 'library:create-collection',
  renameCollection: 'library:rename-collection',
  deleteCollection: 'library:delete-collection',
  addToCollection: 'library:add-to-collection',
  removeFromCollection: 'library:remove-from-collection',
  pickCollectionFolder: 'folders:pick',
  linkCollectionFolder: 'folders:link',
  unlinkCollectionFolder: 'folders:unlink',
  rescanCollectionFolder: 'folders:rescan',
  openCollectionFolder: 'folders:open',
  undetectedFolderDocs: 'folders:undetected',
  collectionFolderEvent: 'folders:event',
  missingDocuments: 'documents:missing',
  revealDocument: 'library:reveal',
  relocateDocument: 'documents:relocate',
  deleteDocuments: 'library:delete-documents',
  restoreDocuments: 'library:restore-documents',
  compareCreate: 'compare:create',
  compareList: 'compare:list',
  compareGet: 'compare:get',
  compareAddQuestion: 'compare:add-question',
  compareRemoveQuestion: 'compare:remove-question',
  compareSetDocs: 'compare:set-docs',
  compareRename: 'compare:rename',
  compareDelete: 'compare:delete',
  compareEstimate: 'compare:estimate',
  compareRun: 'compare:run',
  compareCancel: 'compare:cancel',
  compareExportCsv: 'compare:export-csv',
  compareEvent: 'compare:event',
  printInfo: 'print:info',
  printSource: 'print:source',
  printBegin: 'print:begin',
  printAddSheet: 'print:add-sheet',
  printRun: 'print:run',
  printAbort: 'print:abort',
  findDuplicates: 'duplicates:find',
  duplicateGroups: 'duplicates:groups',
  dismissDuplicate: 'duplicates:dismiss',
  getSummary: 'summary:get',
  saveSummary: 'summary:save',
  generateSummary: 'summary:generate',
  runCollectionCheck: 'collection-check:run',
  dismissCollectionCheck: 'collection-check:dismiss',
  mergeCollections: 'collection-check:merge',
  markdownPending: 'markdown:pending',
  languagePending: 'markdown:language-pending',
  saveLanguage: 'markdown:save-language',
  markdownSource: 'markdown:source',
  saveMarkdown: 'markdown:save',
  followMarkdown: 'markdown:follow',
  markdownSummary: 'markdown:summary',
  setStarred: 'library:set-starred',
  getSettings: 'settings:get',
  setClaudeModel: 'settings:set-model',
  setClaudeProvider: 'settings:set-provider',
  setMyField: 'settings:set-my-field',
  listJournalLists: 'journals:lists',
  importJournalList: 'journals:import',
  deleteJournalList: 'journals:delete',
  cliLoginState: 'settings:cli-login-state',
  cliLogin: 'settings:cli-login',
  cliVersion: 'settings:cli-version',
  cliUpdate: 'settings:cli-update',
  choosePaperFolder: 'settings:choose-paper-folder',
  chooseWatchFolder: 'settings:choose-watch-folder',
  setPreference: 'settings:set-preference',
  downloadArrivedEvent: 'watch:arrived-event',
  setApiKey: 'settings:set-api-key',
  clearApiKey: 'settings:clear-api-key',
  chatHistory: 'ask:history',
  docUsage: 'usage:doc',
  usageSummary: 'usage:summary',
  translationInfo: 'translate:info',
  queueTranslation: 'translate:queue',
  regenerateGlossary: 'translate:regenerate-glossary',
  translationEstimate: 'translate:estimate',
  translationJobs: 'translate:jobs',
  moveTranslation: 'translate:move',
  retryTranslations: 'translate:retry',
  translationJobsEvent: 'translate:jobs-event',
  translationFailureEvent: 'translate:failure-event',
  translationReady: 'translate:ready',
  analyzeEvent: 'translate:analyze-event',
  reportAnalysis: 'translate:analysis-report',
  askQuitEvent: 'app:ask-quit-event',
  confirmQuit: 'app:confirm-quit',
  rendererTaskEvent: 'claude-link:task-event',
  rendererTaskDone: 'claude-link:task-done',
  claudeLinkReady: 'claude-link:ready',
  claudeChangedEvent: 'claude-link:changed-event',
  claudeChanges: 'claude-link:changes',
  revertClaudeChange: 'claude-link:revert',
  startTranslation: 'translate:start',
  cancelTranslation: 'translate:cancel',
  focusTranslation: 'translate:focus',
  openTranslation: 'translate:open',
  deleteTranslation: 'translate:delete',
  translationEvent: 'translate:event',
  clearChat: 'ask:clear',
  ask: 'ask:send',
  cancelAsk: 'ask:cancel',
  askEvent: 'ask:event',
} as const;

/** 질문에 쓸 수 있는 Claude 모델 (첫 번째가 기본값) */
export const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (가장 정확, 기본값)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (빠르고 저렴)' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (가장 빠르고 저렴)' },
] as const;
