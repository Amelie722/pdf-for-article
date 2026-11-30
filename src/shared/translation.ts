// 3단계 논문 번역: 화면(추출)·main(번역·렌더링)이 함께 쓰는 데이터 형태.
import type { NormRect, UsageTotal } from './types';

/** 문장 하나: 번역 단위. rects는 원문 쪽에서의 위치 (페이지 대비 비율, 왼쪽 위 기준) */
export interface TSentence {
  id: string;
  text: string;
  rects: NormRect[];
}

/** refs: 참고문헌, front: 첫 쪽 초록 위의 학술지 머리말·저자·소속 */
export type SkipReason = 'refs' | 'math' | 'short' | 'url' | 'front';

/** 문단·제목·캡션 등 한 덩어리. 좌표는 PDF 단위(pt, 왼쪽 아래 기준) */
export interface TBlock {
  id: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** 대표 글자 크기 (pt) */
  size: number;
  sentences: TSentence[];
  /** 번역하지 않는 블록 */
  skip?: SkipReason;
  /** 블록 뒤 배경색 [r, g, b] (0~1). 원문을 덮을 때 이 색을 쓴다 (없으면 흰색) */
  bg?: [number, number, number];
  /** 표의 한 칸 (짧게 번역, 통계 기호는 그대로) */
  cell?: boolean;
}

export interface TPage {
  /** 1부터 */
  page: number;
  /** viewBox [x0, y0, x1, y1] */
  view: [number, number, number, number];
  blocks: TBlock[];
}

export interface GlossaryEntry {
  term: string;
  /** 원문 유지면 term과 같게, 아니면 '한글(원문)' 등 */
  ko: string;
}

export type TranslationStatus = 'none' | 'glossary' | 'review' | 'translating' | 'rendering' | 'done' | 'canceled' | 'error';

/** 지금 하고 있는 단계 */
export type TranslationStage = 'glossary' | 'translate' | 'render';

/** 번역 중 실시간 진행 (작업 중일 때만) */
export interface LiveProgress {
  stage: TranslationStage;
  /** 이 단계를 시작한 시각 (ms) */
  stageStartedAt: number;
  /** 번역을 끝낸 문장 수 / 전체 번역할 문장 수 */
  sentDone: number;
  sentTotal: number;
  /** 지금 번역 중인 쪽 (1부터) */
  currentPage: number;
  /** 남은 예상 시간 (ms), 아직 모르면 null */
  etaMs: number | null;
}

export interface TranslationInfo {
  docId: string;
  status: TranslationStatus;
  /** 논문 분야 (예: 교육공학). 용어집·번역이 이 분야 용어를 따른다 */
  field: string;
  /** 이 분야에 저장된 내 용어 수 (다음 논문에도 재사용) */
  fieldTermCount: number;
  totalPages: number;
  donePages: number;
  /** 번역본 파일 경로 (done일 때) */
  outPath: string;
  glossary: GlossaryEntry[];
  error?: string;
  usage: UsageTotal;
  live?: LiveProgress;
  /** 남은 번역의 예상 (실제 번역 기록으로 맞춘 대략값) */
  estimate?: { pages: number; sentences: number; chars: number; minutes: number; usd: number };
  /** 예전 추출 방식으로 번역함 (표 칸 번역 등 개선 전) */
  extractOutdated?: boolean;
  /** 참고문헌 목록을 번역하지 않음 (처음 번역할 때 고른 값) */
  excludeRefs?: boolean;
}

/**
 * 라이브러리에 보여 줄 번역의 실제 상태 (번역이 전혀 없으면 null).
 * glossary: 용어집을 만드는 중, review: 용어집이 다 돼서 사용자가 확인해야 시작함,
 * running: 번역하는 중, stopped: 멈춤(이어서 할 수 있음), failed: 실패(다시 할 수 있음),
 * done: 다 했고 번역본 파일도 있음, missing: 다 했지만 파일이 없어짐(논문을 열면 저장된 번역으로 다시 만든다)
 */
export interface TranslationBrief {
  state: 'glossary' | 'review' | 'running' | 'stopped' | 'failed' | 'done' | 'missing';
  donePages: number;
  totalPages: number;
}

/** 문장 하나의 원문·번역 위치 (하이라이트 연결용) */
export interface SentenceLink {
  id: string;
  page: number;
  orig: NormRect[];
  ko: NormRect[];
  text: string;
  koText: string;
}

export interface OpenedTranslation {
  data: Uint8Array;
  links: SentenceLink[];
  outPath: string;
  /** 아직 번역하지 않은 쪽 (번역 중·멈춤일 때). 번역본 보기에서 흐리게 표시한다 */
  pendingPages: number[];
  /** 번역문을 덮어 그린 영역 (쪽 번호, 쪽 대비 비율). 이 안의 원문 글자는 가려져 있어 선택되지 않게 한다 */
  covers: Array<{ page: number; x: number; y: number; w: number; h: number }>;
}

/**
 * 번역용 추출 방식의 판. 추출을 고치면 올린다 (2: 표를 칸 단위로).
 * 예전 판으로 번역한 논문은 '새 방식으로 다시 번역'을 권하고, 이미 번역한 문장은 다시 쓴다.
 */
export const EXTRACT_VERSION = 2;

export interface TranslateOptions {
  /** 참고문헌 목록은 번역하지 않음 (기본 true) */
  excludeRefs: boolean;
  /** 사용자가 정한 분야. 비우면 Claude가 판정 */
  field?: string;
  /** 이미 용어집이 있어도 다시 만든다 (분야를 바꿨을 때) */
  regenerate?: boolean;
}
