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

/** 번역을 맡길 때의 선택 */
export interface TranslationJobOptions {
  /** 참고문헌 목록은 번역하지 않음 (기본 true) */
  excludeRefs?: boolean;
  /** 용어집이 되면 멈추고, 사용자가 확인한 뒤 번역 (기본은 이어서 번역) */
  reviewFirst?: boolean;
  /** 사용자가 용어집을 확인함 */
  approved?: boolean;
  /** 새 방식으로 다시 분석해, 달라진 부분만 다시 번역 */
  upgrade?: boolean;
}

/** 번역 줄 전체가 기다리는 이유. limit: 사용량 한도, network: 인터넷·서버, action: 사용자가 할 일이 있음(로그인 등) */
export interface TranslationHold {
  kind: 'limit' | 'network' | 'action';
  why: string;
  /** 저절로 다시 해 볼 시각 (ms). null이면 [지금 다시 시도]를 눌러야 한다 */
  retryAt: number | null;
}
export function holdText(h: TranslationHold): string {
  const when = h.retryAt ? `${new Date(h.retryAt).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' })}에 저절로 다시 시도해요.` : '해결한 뒤 [지금 다시 시도]를 눌러 주세요.';
  const what = h.kind === 'limit' ? 'Claude 사용량 한도에 걸려 기다리고 있어요.' : h.kind === 'network' ? '인터넷이나 Claude 서버 문제로 기다리고 있어요.' : h.why;
  return `${what} ${when} 번역한 쪽은 저장돼 있어요.`;
}

/** 번역 작업 목록 (하고 있는 것이 맨 앞) */
export interface TranslationJobs {
  jobs: Array<{ docId: string; title: string; running: boolean; text: string; percent: number | null }>;
  hold: TranslationHold | null;
}

/** 번역하지 못한 논문과 이유 (앱 안 알림용) */
export interface TranslationFailure {
  docId: string;
  fileName: string;
  title: string;
  why: string;
}

/** 지금 하고 있는 단계 */
export type TranslationStage = 'extract' | 'glossary' | 'translate' | 'render';

/** 번역 중 실시간 진행 (작업 중일 때만) */
export interface LiveProgress {
  stage: TranslationStage;
  /** 이 단계를 시작한 시각 (ms) */
  stageStartedAt: number;
  /** 번역을 끝낸 문장 수 / 전체 번역할 문장 수 (본문 분석 중에는 쪽 수) */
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
  /** 번역 줄에 있으면: 하는 중인지, 앞에 몇 편이 있는지, 줄 전체가 기다리는 이유 */
  job?: { running: boolean; ahead: number; hold: TranslationHold | null };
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
 * waiting: 번역 줄에서 차례를 기다림, running: 번역하는 중(준비 포함), stopped: 멈춤(이어서 할 수 있음), failed: 실패(다시 할 수 있음),
 * done: 다 했고 번역본 파일도 있음, missing: 다 했지만 파일이 없어짐(논문을 열면 저장된 번역으로 다시 만든다)
 */
export interface TranslationBrief {
  state: 'waiting' | 'glossary' | 'review' | 'running' | 'stopped' | 'failed' | 'done' | 'missing';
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
}
