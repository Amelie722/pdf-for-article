// 여러 논문에 같은 질문하기 (Elicit처럼 논문별 답을 표로): main과 renderer가 함께 쓰는 형태.
// 행 = 논문, 열 = 질문. 칸마다 Claude에게 따로 묻는다 (재료: 문서 MD, 쪽 표시 [p.N]).

export interface CompareSession {
  id: string;
  title: string;
  docIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CompareQuestion {
  id: string;
  sessionId: string;
  question: string;
  sort: number;
}

export type CompareCellStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped';

export interface CompareCell {
  sessionId: string;
  questionId: string;
  docId: string;
  status: CompareCellStatus;
  /** 답 (논문에 내용이 없으면 found=false, "언급 없음") */
  answer: string;
  found: boolean;
  /** 근거 쪽 */
  pages: number[];
  /** 근거 원문 (짧게, 논문 그대로) — 누르면 본문에서 찾아 강조 */
  quote: string;
  /** 자동으로 칸을 나눈 표가 있는 쪽에서 나온 수치: 원문 확인이 필요 */
  verify: boolean;
  error: string;
}

export interface CompareDoc {
  docId: string;
  title: string;
  byline: string;
  path: string;
  /** MD 상태: ok면 질문할 수 있음 */
  md: 'ok' | 'missing' | 'notext' | 'error';
}

export interface CompareDetail {
  session: CompareSession;
  docs: CompareDoc[];
  questions: CompareQuestion[];
  cells: CompareCell[];
}

/** 시작 전에 보여 줄 예상 */
export interface CompareEstimate {
  /** 물어볼 칸 수 (논문 × 질문 중 아직 답이 없는 것) */
  calls: number;
  /** 보낼 글자 수 합 */
  chars: number;
  /** 대략의 입력 토큰 (글자 수로 어림) */
  tokens: number;
  /** 대략 걸릴 시간(초) */
  seconds: number;
  model: string;
  /** MD가 없어 못 묻는 논문 */
  missing: Array<{ docId: string; title: string; reason: string }>;
}

/** 진행 알림 */
export interface CompareEvent {
  sessionId: string;
  cell?: CompareCell;
  /** 진행 n/전체 */
  done: number;
  total: number;
  running: boolean;
}
