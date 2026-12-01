// 본문에서 글자 찾기의 계산 부분 (화면 요소와 무관). 본문 찾기(modules/find.ts)와 근거 찾기(modules/cite.ts)가 함께 쓴다.
// 쪽마다 글자 조각(item) 목록을 받아 "비교용 글자 줄"을 만들고, 찾은 곳을 조각 번호·글자 위치로 돌려준다.
// 화면에 그리지 않은 쪽도 찾을 수 있고, 나중에 여러 문서에서 찾기로 넓힐 때도 그대로 쓸 수 있다.

const LIGATURES: Record<string, string> = { 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };

/** 비교용 글자: 소문자, 리가처 풀기, 따옴표 통일. 공백·하이픈·대시는 뺀다. */
export function baseChar(c: string): string {
  if (LIGATURES[c]) return LIGATURES[c];
  if (/[\s­\-‐‑‒–—]/.test(c)) return '';
  if (/[‘’‛′]/.test(c)) return "'";
  if (/[“”„″]/.test(c)) return '"';
  return c.toLowerCase();
}

/** 글자 앞의 이음새: none 붙어 있음, space 띄어쓰기·줄바꿈, hyphen 하이픈(줄 끝 하이픈 포함) */
type Gap = 'none' | 'space' | 'hyphen';

export interface TextPiece {
  str: string;
  /** 이 조각 뒤에서 줄이 바뀜 */
  eol?: boolean;
  /** 찾지 않을 조각 (번역문으로 덮여 화면에 안 보이는 원문) */
  hidden?: boolean;
}

/** 비교용 글자 줄과, 각 글자가 원래 어느 조각의 몇 번째 글자였는지 */
export interface TextIndex {
  hay: string;
  item: number[];
  start: number[];
  end: number[];
  gap: Gap[];
}

export interface TextMatch {
  /** 조각 번호 → 그 조각에서 찾은 범위 [시작, 끝) */
  spans: Array<{ item: number; start: number; end: number }>;
}

// 한글은 자모로 풀어 비교한다: 자모가 풀린 채 저장된 PDF에서도 찾을 수 있다
const isMedialOrFinal = (c: string | undefined) => !!c && c >= 'ᅠ' && c <= 'ᇿ';
const isCjk = (c: string) => /[ᄀ-ᇿ぀-ヿ㄰-㆏㐀-鿿가-힯]/.test(c);
const isWord = (c: string) => /[\p{L}\p{N}]/u.test(c);
const isDigit = (c: string) => /\p{N}/u.test(c);

export function buildIndex(pieces: TextPiece[]): TextIndex {
  const out: string[] = [];
  const index: TextIndex = { hay: '', item: [], start: [], end: [], gap: [] };
  let gap: Gap = 'none';
  pieces.forEach((p, item) => {
    if (p.hidden) {
      gap = 'space'; // 숨긴 조각을 사이에 두고 앞뒤 글자가 이어진 것으로 보지 않게
      return;
    }
    let off = 0;
    for (const ch of p.str) {
      const from = off;
      off += ch.length;
      if (/[​-‍﻿⁠]/.test(ch)) continue; // 폭이 없는 글자
      if (/[­\-‐‑‒–—−]/.test(ch)) {
        gap = 'hyphen';
        continue;
      }
      if (/\s/.test(ch)) {
        if (gap === 'none') gap = 'space';
        continue;
      }
      const folded = Array.from(ch.normalize('NFKD'), baseChar).join('').replace(/[̀-ͯ]/g, '');
      for (let k = 0; k < folded.length; k++) {
        out.push(folded[k]);
        index.item.push(item);
        index.start.push(from);
        index.end.push(off);
        index.gap.push(gap);
        gap = 'none';
      }
    }
    if (p.eol && gap === 'none') gap = 'space';
  });
  index.hay = out.join('');
  return index;
}

/** 이웃한 두 글자의 이음새가 찾는 말과 맞는지 ("in a"가 "final" 안에서 잡히거나 "35"가 "3–5"에서 잡히지 않게) */
function gapFits(prev: string, cur: string, want: Gap, have: Gap): boolean {
  if (want === have) return true;
  // 한글은 줄바꿈·글자 사이 빈칸이 제멋대로인 PDF가 많아 띄어쓰기를 따지지 않는다. 문장 부호 앞뒤도 마찬가지
  if (isCjk(prev) || isCjk(cur) || !isWord(prev) || !isWord(cur)) return true;
  if (isDigit(prev) && isDigit(cur)) return false;
  // 줄 끝에서 하이픈으로 끊긴 낱말("effi-cacy")과 하이픈으로 이은 말("self-efficacy")은 어느 쪽으로 써도 찾는다
  return want === 'hyphen' || have === 'hyphen';
}

/** 찾을 말에서 실제로 비교할 글자가 있는지 */
export const isSearchable = (query: string) => buildIndex([{ str: query }]).hay.length > 0;

export function findMatches(index: TextIndex, query: string): TextMatch[] {
  const q = buildIndex([{ str: query.trim() }]);
  const n = q.hay.length;
  const out: TextMatch[] = [];
  if (!n) return out;
  let at = index.hay.indexOf(q.hay);
  while (at >= 0) {
    // 글자 하나의 앞부분만 맞은 것은 뺀다 ("가"를 찾는데 "각"이 잡히지 않게)
    let ok = !isMedialOrFinal(index.hay[at]) && !isMedialOrFinal(index.hay[at + n]);
    for (let k = 1; ok && k < n; k++) ok = gapFits(q.hay[k - 1], q.hay[k], q.gap[k], index.gap[at + k]);
    if (ok) {
      const spans: TextMatch['spans'] = [];
      for (let k = at; k < at + n; k++) {
        const last = spans[spans.length - 1];
        if (last?.item === index.item[k]) last.end = Math.max(last.end, index.end[k]);
        else spans.push({ item: index.item[k], start: index.start[k], end: index.end[k] });
      }
      out.push({ spans });
    }
    at = index.hay.indexOf(q.hay, at + (ok ? n : 1));
  }
  return out;
}

/** 쪽 안의 범위를 쪽 대비 비율(0~1) 사각형으로. box: 쪽 요소의 화면 위치 */
export function rangeRects(range: Range, box: DOMRect): Array<{ x: number; y: number; w: number; h: number }> {
  return Array.from(range.getClientRects())
    .filter((r) => r.width > 1 && r.height > 1)
    .map((r) => ({ x: (r.left - box.left) / box.width, y: (r.top - box.top) / box.height, w: r.width / box.width, h: r.height / box.height }));
}

export interface Cover {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 번역본에서 번역문으로 덮여 화면에 안 보이는 원문 조각인지 (선택·복사·찾기에서 함께 뺀다).
 * cx, cy: 조각 가운데의 쪽 대비 비율. 한글 조각은 그려 넣은 번역이므로 덮인 것이 아니다.
 */
export function isCovered(text: string, cx: number, cy: number, covers: Cover[]): boolean {
  return !/[가-힣]/.test(text) && covers.some((c) => cx >= c.x && cx <= c.x + c.w && cy >= c.y && cy <= c.y + c.h);
}
