// 인쇄: main과 renderer가 함께 쓰는 형태.

export type PrintSide = 'orig' | 'ko';

/** 인쇄 창에 보여 줄 문서 정보 */
export interface PrintInfo {
  docId: string;
  fileName: string;
  /** 번역본 PDF를 인쇄할 수 있는지, 못 하면(또는 일부만 번역됐으면) 그 안내 */
  ko: { available: boolean; note: string };
}

/** 인쇄할 종이 한 장: 인쇄용으로 새로 그린 그림과 원래 쪽 크기(pt) */
export interface PrintSheet {
  png: Uint8Array;
  width: number;
  height: number;
}

/** 끝에 붙이는 메모 목록 (쪽 위의 번호와 짝) */
export interface PrintNotes {
  title: string;
  items: Array<{ no: number; page: number; quote: string; ko: string; note: string }>;
}

export interface PrintOptions {
  title: string;
  /** 종이를 가로로 (인쇄할 쪽이 대부분 가로일 때) */
  landscape: boolean;
  notes: PrintNotes[];
}

export interface PrintResult {
  /** sent: 프린터(Windows)로 넘김, canceled: 인쇄 창에서 취소, failed: 실패 */
  status: 'sent' | 'canceled' | 'failed';
  error?: string;
}

/**
 * "1-5, 8" 같은 쪽 범위를 쪽 번호 목록으로 (겹치면 한 번만, 앞쪽부터). "3-"은 3쪽부터 끝까지.
 * 잘못 쓴 것은 조용히 버리지 않고 이유를 던진다.
 */
export function parsePageRange(input: string, total: number): number[] {
  const parts = input.split(/[,，]/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw new Error('인쇄할 쪽을 써 주세요. 예: 1-5, 8');
  const pages = new Set<number>();
  for (const part of parts) {
    const m = part.match(/^(\d{1,6})(?:\s*([-–~∼])\s*(\d{1,6})?)?$/);
    if (!m) throw new Error(`"${part}"을(를) 쪽 번호로 읽을 수 없어요. 예: 1-5, 8`);
    const from = Number(m[1]);
    const to = m[3] ? Number(m[3]) : m[2] ? total : from;
    if (from < 1 || from > total || to > total) throw new Error(`이 문서는 1쪽부터 ${total}쪽까지예요 ("${part}")`);
    if (to < from) throw new Error(`"${part}": 앞 번호가 뒤 번호보다 커요`);
    for (let i = from; i <= to; i++) pages.add(i);
  }
  return [...pages].sort((a, b) => a - b);
}
