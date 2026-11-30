// 논문 → Markdown(MD) 변환: main과 renderer가 함께 쓰는 형태.
// 나중에 "같은 질문을 여러 논문에 묻고 답을 표로 비교"하는 기능의 재료. 쪽(<!-- p.N -->)과 절(## 제목)을 살린다.

/**
 * 변환기 버전. 변환 방식(절 찾기·읽기 순서·표 등)을 고치면 올린다.
 * 앱이 켜질 때 이 버전보다 낮게 만든 MD는 백그라운드에서 다시 만든다.
 */
export const MD_VERSION = 1;

/** MD 파일 맨 위 서지 머리(YAML)에 적는 변환기 이름. 이 앱이 만든 파일인지 알아보는 표시이기도 하다 */
export const MD_CONVERTER = 'paper-reader-md';

/** ok: 만듦, notext: 글자가 없는 PDF(스캔 등)라 만들지 않음, error: 실패 */
export type MarkdownStatus = 'ok' | 'notext' | 'error';

export interface MarkdownState {
  status: MarkdownStatus;
  /** MD 파일 경로 (ok일 때) */
  path: string;
  version: number;
  error: string;
  updatedAt: string;
}

/** 변환에 필요한 원본: PDF 내용과 서지 */
export interface MarkdownSource {
  data: Uint8Array;
  meta: MarkdownMeta;
}

export interface MarkdownMeta {
  docId: string;
  /** 논문인지 일반 문서인지 (MD 머리에 kind로 적는다) */
  isPaper: boolean;
  fileName: string;
  title: string;
  authors: string[];
  year: number | null;
  journal: string;
  doi: string;
}

/** 화면에서 변환한 결과를 main에 넘긴다 (main이 파일로 쓴다) */
export interface MarkdownResult {
  status: MarkdownStatus;
  md?: string;
  pages: number;
  error?: string;
}

/** 일괄 변환 진행 상황 */
export interface MarkdownSummary {
  /** MD를 만들 대상(서지 창에서 적용한 문서) 수 */
  total: number;
  /** 아직 적용하지 않아 만들지 않은 문서 수 (오류가 아님) */
  waiting: number;
  /** 지금 버전으로 다 만든 수 (글자 없음 포함) */
  done: number;
  notext: Array<{ docId: string; title: string }>;
  errors: Array<{ docId: string; title: string; error: string }>;
}
