// 번역용 추출: pdf.js 글자 조각 → 줄 → 블록(문단·제목·캡션) → 문장. 각 문장의 원문 위치도 함께 구한다.
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { NormRect } from '../shared/types';
import type { SkipReason, TBlock, TPage, TSentence } from '../shared/translation';

interface Item {
  str: string;
  x: number;
  y: number; // 기준선
  w: number;
  size: number;
  font: string;
}

interface Char {
  ch: string;
  x: number;
  line: number;
}

interface Line {
  items: Item[];
  x0: number;
  x1: number;
  y: number;
  size: number;
}

interface RawBlock {
  lines: Line[];
  x0: number;
  x1: number;
  size: number;
  font: string;
}

/** 줄의 대표 글꼴: 글자를 가장 많이 차지한 글꼴 */
function lineFont(l: Line): string {
  const n = new Map<string, number>();
  for (const it of l.items) n.set(it.font, (n.get(it.font) ?? 0) + it.str.trim().length);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)] ?? 0;
};

/** 글자 조각을 줄로 */
function toLines(items: Item[]): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: Line[] = [];
  for (const it of sorted) {
    const line = [...lines]
      .reverse()
      .find((l) => Math.abs(l.y - it.y) < Math.max(l.size, it.size) * 0.45 && it.x >= l.x0 - it.size && it.x - l.x1 < it.size * 1.2);
    if (line) {
      line.items.push(it);
      line.x0 = Math.min(line.x0, it.x);
      line.x1 = Math.max(line.x1, it.x + it.w);
      line.size = Math.max(line.size, it.size);
    } else {
      lines.push({ items: [it], x0: it.x, x1: it.x + it.w, y: it.y, size: it.size });
    }
  }
  for (const l of lines) l.items.sort((a, b) => a.x - b.x);
  return lines;
}

/** 줄을 블록으로: 글자 크기가 비슷하고, 바로 아래 줄이며, 가로로 겹치면 같은 블록 (2단 편집도 단별로 나뉨) */
function toBlocks(lines: Line[]): RawBlock[] {
  const sorted = [...lines].sort((a, b) => b.y - a.y || a.x0 - b.x0);
  const blocks: RawBlock[] = [];
  for (const l of sorted) {
    let best: RawBlock | null = null;
    let bestGap = Infinity;
    for (const b of blocks) {
      const last = b.lines[b.lines.length - 1];
      const gap = last.y - l.y;
      const overlap = Math.min(b.x1, l.x1) - Math.max(b.x0, l.x0);
      // 제목·소제목(조금 큰 글씨)이 본문과 합쳐지지 않도록 크기 차이는 6%까지만 같은 블록으로 본다
      const sameSize = Math.abs(b.size - l.size) <= Math.max(b.size, l.size) * 0.06;
      const sameFont = b.font === lineFont(l);
      if (sameSize && sameFont && gap > 0 && gap < l.size * 2.1 && overlap > Math.min(b.x1 - b.x0, l.x1 - l.x0) * 0.3 && gap < bestGap) {
        best = b;
        bestGap = gap;
      }
    }
    if (best) {
      best.lines.push(l);
      best.x0 = Math.min(best.x0, l.x0);
      best.x1 = Math.max(best.x1, l.x1);
    } else {
      blocks.push({ lines: [l], x0: l.x0, x1: l.x1, size: l.size, font: lineFont(l) });
    }
  }
  return blocks;
}

const ABBR = /\b(e\.g|i\.e|et al|fig|figs|eq|eqs|vs|cf|dr|mr|ms|no|vol|pp|sec|ref|refs|tab|approx|etc|al|resp|ch|st)\.$/i;

/** 블록 글자를 문장으로 나눈다. 반환: [시작, 끝) 글자 위치 */
function splitSentences(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let start = 0;
  const re = /[.!?。][)"'”’\]]*\s+(?=[A-Z0-9“"'(\[가-힣])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].trimEnd().length;
    const before = text.slice(Math.max(start, end - 12), end);
    if (ABBR.test(before) || /\b[A-Z]\.$/.test(before)) continue; // 약어·이니셜
    out.push([start, end]);
    start = m.index + m[0].length;
  }
  if (start < text.length) out.push([start, text.length]);
  return out.filter(([a, b]) => text.slice(a, b).trim());
}

function skipReason(text: string): SkipReason | undefined {
  const t = text.trim();
  const letters = (t.match(/[A-Za-z가-힣]/g) ?? []).length;
  if (letters < 2) return 'short';
  if (/^(https?:\/\/|www\.|doi:|10\.\d{4,})\S*$/i.test(t)) return 'url';
  const nonSpace = t.replace(/\s/g, '').length;
  if (nonSpace > 6 && letters / nonSpace < 0.4) return 'math';
  return undefined;
}

export async function extractForTranslation(
  pdf: PDFDocumentProxy,
  opts: { excludeRefs: boolean },
  onProgress?: (page: number, total: number) => void,
): Promise<TPage[]> {
  const pages: TPage[] = [];
  let inRefs = false;
  for (let p = 1; p <= pdf.numPages; p++) {
    onProgress?.(p, pdf.numPages);
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const [vx0, vy0, vx1, vy1] = vp.viewBox as [number, number, number, number];
    const W = vx1 - vx0;
    const H = vy1 - vy0;
    const content = await page.getTextContent();
    // 배경색을 알기 위해 쪽을 작게 그려 둔다 (색 상자 위 글자를 흰색으로 덮지 않도록)
    const SCALE = 0.75;
    const bgVp = page.getViewport({ scale: SCALE });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(bgVp.width);
    canvas.height = Math.ceil(bgVp.height);
    const g = canvas.getContext('2d', { willReadFrequently: true })!;
    await page.render({ canvasContext: g, viewport: bgVp }).promise;
    /** 블록 영역에서 가장 흔한 색 = 배경 (글자는 소수) */
    const sampleBg = (x0: number, y0: number, x1: number, y1: number): [number, number, number] | undefined => {
      const px = (x: number) => Math.round((x - vx0) * SCALE);
      const py = (y: number) => Math.round((vy1 - y) * SCALE);
      const left = Math.max(0, px(x0) - 2);
      const top = Math.max(0, py(y1) - 2);
      const w = Math.min(canvas.width - left, px(x1) - px(x0) + 4);
      const h = Math.min(canvas.height - top, py(y0) - py(y1) + 4);
      if (w <= 0 || h <= 0) return undefined;
      const img = g.getImageData(left, top, w, h).data;
      const counts = new Map<number, number>();
      for (let i = 0; i < img.length; i += 4 * 3) {
        const key = ((img[i] >> 3) << 10) | ((img[i + 1] >> 3) << 5) | (img[i + 2] >> 3);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      let best = 0;
      let bestN = -1;
      for (const [k, n] of counts) if (n > bestN) [best, bestN] = [k, n];
      const c: [number, number, number] = [((best >> 10) & 31) * 8 + 4, ((best >> 5) & 31) * 8 + 4, (best & 31) * 8 + 4];
      return c.every((v) => v > 240) ? undefined : (c.map((v) => v / 255) as [number, number, number]);
    };
    const items: Item[] = [];
    for (const raw of content.items as any[]) {
      if (!('str' in raw) || !raw.str) continue;
      const t = raw.transform as number[];
      const size = Math.hypot(t[2], t[3]) || Math.abs(t[3]) || raw.height || 10;
      if (Math.abs(t[1]) > 0.01) continue; // 회전된 글자(세로 여백 문구 등)는 제외
      items.push({ str: raw.str, x: t[4], y: t[5], w: raw.width, size, font: String(raw.fontName ?? '') });
    }
    const raw = toBlocks(toLines(items));
    // 읽는 순서: 위에서 아래, 같은 높이대면 왼쪽 단 먼저
    const bodySize = median(items.map((i) => i.size));
    const lineText = (l: Line) => l.items.map((i) => i.str).join(' ');
    const titleSize = Math.max(0, ...raw.map((b) => b.size));
    // 첫 쪽: 'Abstract/초록' 블록의 윗선. 이보다 위는 앞머리(front)로 본다
    const abstractBlock = p === 1 ? raw.find((b) => /^\s*(abstract|초\s?록|요\s?약)\b/i.test(lineText(b.lines[0]))) : undefined;
    const frontLimit = abstractBlock ? abstractBlock.lines[0].y + abstractBlock.size : null;
    const mid = vx0 + W / 2;
    raw.sort((a, b) => {
      const colA = a.x1 <= mid + 5 ? 0 : a.x0 >= mid - 5 ? 1 : -1;
      const colB = b.x1 <= mid + 5 ? 0 : b.x0 >= mid - 5 ? 1 : -1;
      if (colA !== colB && colA >= 0 && colB >= 0) return colA - colB;
      return b.lines[0].y - a.lines[0].y;
    });

    const norm = (x0: number, yTop: number, x1: number, yBot: number): NormRect => ({
      x: (x0 - vx0) / W,
      y: (vy1 - yTop) / H,
      w: (x1 - x0) / W,
      h: (yTop - yBot) / H,
    });

    const blocks: TBlock[] = [];
    raw.forEach((b, bi) => {
      // 블록 글자와 각 글자의 위치
      const chars: Char[] = [];
      b.lines.forEach((l, li) => {
        if (li > 0) {
          const prev = chars[chars.length - 1];
          if (prev?.ch === '-' && /^[a-z]/.test(l.items[0].str)) chars.pop(); // 줄 끝 하이픈 이어 붙이기
          else chars.push({ ch: ' ', x: l.x0, line: li });
        }
        l.items.forEach((it, ii) => {
          if (ii > 0) {
            const prev = l.items[ii - 1];
            const gap = it.x - (prev.x + prev.w);
            if (gap > it.size * 0.15 && !/\s$/.test(prev.str) && !/^\s/.test(it.str)) chars.push({ ch: ' ', x: prev.x + prev.w, line: li });
          }
          const n = it.str.length;
          // 기호 글꼴 글머리표(사용자 정의 영역 문자·\uFFFD)는 번역에 보낼 때 •로 바꿔 둔다
          for (let k = 0; k < n; k++) chars.push({ ch: /[\uE000-\uF8FF\uFFFD]/.test(it.str[k]) ? '•' : it.str[k], x: it.x + (it.w * k) / n, line: li });
        });
      });
      const text = chars.map((c) => c.ch).join('');
      const top = b.lines[0].y + b.size * 0.9;
      const bottom = b.lines[b.lines.length - 1].y - b.size * 0.28;
      const id = `p${p}b${bi}`;

      let skip = skipReason(text);
      // 첫 쪽 초록 위(학술지 머리말·저자·소속)는 제목만 번역한다
      if (frontLimit !== null && b.lines[0].y > frontLimit && b.size < titleSize - 0.5) skip = skip ?? 'front';
      const isHeading = b.lines.length <= 2 && b.size >= bodySize * 1.05;
      if (opts.excludeRefs && /^\s*(\d+\.?\s*)?(references|bibliography|literature cited|works cited|참고\s?문헌)\s*$/i.test(text)) {
        inRefs = true; // 제목은 번역하고, 그 뒤 목록은 건너뜀
      } else if (inRefs && opts.excludeRefs && !(isHeading && /appendix|부록/i.test(text))) {
        skip = skip ?? 'refs';
      }
      if (inRefs && isHeading && /appendix|부록/i.test(text)) inRefs = false;

      const sentences: TSentence[] = splitSentences(text).map(([a, e], si) => {
        const rects: NormRect[] = [];
        const byLine = new Map<number, Char[]>();
        for (const c of chars.slice(a, e)) {
          if (c.ch === ' ') continue;
          if (!byLine.has(c.line)) byLine.set(c.line, []);
          byLine.get(c.line)!.push(c);
        }
        for (const [li, cs] of byLine) {
          const l = b.lines[li];
          const last = cs[cs.length - 1];
          const lastItem = l.items.find((it) => last.x >= it.x && last.x < it.x + it.w + 0.01);
          const charW = lastItem ? lastItem.w / Math.max(1, lastItem.str.length) : l.size * 0.5;
          rects.push(norm(cs[0].x, l.y + l.size * 0.85, last.x + charW, l.y - l.size * 0.25));
        }
        return { id: `${id}s${si}`, text: text.slice(a, e).trim(), rects };
      });
      blocks.push({ id, x0: b.x0, y0: bottom, x1: b.x1, y1: top, size: b.size, sentences, skip, bg: skip ? undefined : sampleBg(b.x0, bottom, b.x1, top) });
    });
    pages.push({ page: p, view: [vx0, vy0, vx1, vy1], blocks });
    page.cleanup();
  }
  return pages;
}
