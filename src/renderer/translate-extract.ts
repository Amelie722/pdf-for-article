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
  /** 표의 한 칸 */
  cell?: boolean;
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

type Span = [number, number];

/** 줄에서 글자가 차지한 가로 구간들 (낱말 사이 띄어쓰기 정도의 틈은 이어 붙인다) */
/** 글자 조각이 실제 글자로 차지한 가로 구간 (앞뒤 띄어쓰기 폭은 뺀다: "6 "처럼 뒤에 공백이 붙은 조각이 칸 경계를 덮지 않게) */
function inkSpan(it: Item): Span {
  const n = it.str.length || 1;
  const cw = it.w / n;
  const lead = it.str.length - it.str.trimStart().length;
  const trail = it.str.length - it.str.trimEnd().length;
  return [it.x + lead * cw, it.x + it.w - trail * cw];
}

function occupied(l: Line): Span[] {
  const out: Span[] = [];
  for (const it of l.items) {
    if (!it.str.trim()) continue;
    const s = inkSpan(it);
    const last = out[out.length - 1];
    if (last && s[0] - last[1] < l.size * 0.7) last[1] = Math.max(last[1], s[1]);
    else out.push(s);
  }
  return out;
}

/** 여러 구간의 합집합 (정렬됨) */
function union(spans: Span[]): Span[] {
  const s = [...spans].sort((a, b) => a[0] - b[0]);
  const out: Span[] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]);
    else out.push([x[0], x[1]]);
  }
  return out;
}

const CONTINUES = /(-|,|\/|&|\(|\b(and|or|of|the|a|an|to|in|for|with|on|by|at|from|as|its|their)\s*)$/i;

/**
 * 표 찾기와 칸 나누기.
 * 문단 줄은 낱말이 줄 전체에 고르게 퍼져 있지만, 표의 줄은 칸 사이에 넓은 빈틈이 있고 그 빈틈(세로 칸 경계)이
 * 위아래 줄에서 같은 자리에 있다. 같은 단(왼쪽·오른쪽·전체 폭) 안에서 빈틈이 있는 줄이 2줄 이상 이어지고,
 * 그 줄들의 글자 구간을 모두 합쳐도 비는 세로 띠가 남으면 표로 본다. 표의 줄은 그 띠로 잘라 칸으로 만든다.
 * (예전에는 표의 줄도 문단처럼 묶어서 여러 칸이 한 덩어리로 번역·그려지고, 덩어리끼리 겹쳐 글자가 잘렸다)
 */
function findTables(lines: Line[], mid: number, bodySize: number): { rest: Line[]; cells: RawBlock[] } {
  // 2단 편집이면 왼쪽·오른쪽 단을 따로 본다. 한 단 편집(가운데를 가로지르는 줄이 많음)이면 쪽 전체가 한 구역.
  const crossing = lines.filter((l) => l.x0 < mid - 5 && l.x1 > mid + 5).length;
  const twoColumn = crossing < lines.length * 0.3;
  const regionOf = (l: Line) => (!twoColumn ? 2 : l.x1 <= mid + 5 ? 0 : l.x0 >= mid - 5 ? 1 : 2);
  const inTable = new Set<Line>();
  const rest: Line[] = [];
  const cells: RawBlock[] = [];
  for (const region of [0, 1, 2]) {
    // 같은 높이(기준선)의 줄은 한 행으로 본다. 표의 칸은 서로 멀리 떨어져 있어 줄 만들기에서 따로 떨어진 줄이 되기 때문.
    const parts = new Map<Line, Line[]>();
    const ls: Line[] = [];
    for (const l of lines.filter((x) => regionOf(x) === region).sort((a, b) => b.y - a.y || a.x0 - b.x0)) {
      const row = ls.find((r) => Math.abs(r.y - l.y) < Math.min(r.size, l.size) * 0.45);
      if (row) {
        row.items = [...row.items, ...l.items].sort((a, b) => a.x - b.x);
        row.x0 = Math.min(row.x0, l.x0);
        row.x1 = Math.max(row.x1, l.x1);
        row.size = Math.max(row.size, l.size);
        parts.get(row)!.push(l);
      } else {
        const r: Line = { items: [...l.items], x0: l.x0, x1: l.x1, y: l.y, size: l.size };
        ls.push(r);
        parts.set(r, [l]);
      }
    }
    ls.sort((a, b) => b.y - a.y || a.x0 - b.x0);
    const multi = (l: Line) => occupied(l).length >= 2;
    const inkExt = (l: Line): Span => {
      const o = occupied(l);
      return o.length ? [o[0][0], o[o.length - 1][1]] : [l.x0, l.x1];
    };
    let i = 0;
    while (i < ls.length) {
      if (!multi(ls[i])) {
        i++;
        continue;
      }
      // 표를 위에서부터 한 줄씩 키워 간다.
      // - 빈틈 있는 줄: 지금까지의 글자 구간과 합쳐도 세로 빈 띠가 남으면 같은 표
      // - 빈틈 없는 줄(칸 안 줄바꿈 등): 표와 같은 글자 크기이고 어느 빈 띠도 가로지르지 않으면 같은 표
      // 문단 줄은 단 전체 폭을 차지해 빈 띠를 가로지르므로 거기서 표가 끝난다.
      const size = ls[i].size;
      const guttersOf = (o: Span[]): Span[] => {
        const g: Span[] = [];
        for (let k = 1; k < o.length; k++) if (o[k][0] - o[k - 1][1] >= size * 0.7) g.push([o[k - 1][1], o[k][0]]);
        return g;
      };
      let occ = union(occupied(ls[i]));
      let gutters = guttersOf(occ);
      let multiCount = 1;
      let end = i;
      while (end + 1 < ls.length) {
        const l = ls[end + 1];
        if (ls[end].y - l.y > Math.max(ls[end].size, l.size) * 2.6) break;
        if (multi(l)) {
          const next = union([...occ, ...occupied(l)]);
          const g = guttersOf(next);
          if (!g.length) break;
          occ = next;
          gutters = g;
          multiCount++;
        } else {
          const [lx0, lx1] = inkExt(l);
          const crossing = gutters.some((g) => lx0 < g[0] && lx1 > g[1]);
          if (crossing || Math.abs(l.size - size) > size * 0.08) break;
          occ = union([...occ, ...occupied(l)]);
          gutters = guttersOf(occ);
          if (!gutters.length) break;
        }
        end++;
      }
      // 칸 경계 다듬기: 머리 칸("Class" 등) 하나가 칸 경계에 살짝 걸쳐 빈 띠를 막는 경우가 있어,
      // 표의 줄 가운데 한 줄만 걸친 세로 띠도 칸 경계로 본다.
      {
        const runLines = ls.slice(i, end + 1);
        const x0 = occ[0][0];
        const x1 = occ[occ.length - 1][1];
        const bins = new Array(Math.max(1, Math.ceil((x1 - x0) * 2))).fill(0);
        for (const l of runLines)
          for (const [a, b] of occupied(l)) for (let k = Math.max(0, Math.floor((a - x0) * 2)); k < Math.min(bins.length, Math.ceil((b - x0) * 2)); k++) bins[k]++;
        const loose: Span[] = [];
        let k = 0;
        while (k < bins.length) {
          if (bins[k] > 1) {
            k++;
            continue;
          }
          let e = k;
          while (e < bins.length && bins[e] <= 1) e++;
          // 양 끝(표 바깥)은 경계가 아니다
          if (k > 0 && e < bins.length && (e - k) / 2 >= size * 0.6) loose.push([x0 + k / 2, x0 + e / 2]);
          k = e;
        }
        if (loose.length > gutters.length) gutters = loose;
      }
      // 칸(세로줄) 구간: 빈 띠 사이
      const cols: Span[] = [];
      let start = occ[0][0];
      for (const g of gutters) {
        cols.push([start, g[0]]);
        start = g[1];
      }
      cols.push([start, occ[occ.length - 1][1]]);
      const crosses = (l: Line) => {
        const [lx0, lx1] = inkExt(l);
        return gutters.some((g) => lx0 < g[0] && lx1 > g[1]);
      };
      const tableLines = ls.slice(i, end + 1).filter((l) => !(l.x0 < cols[0][0] - size || l.x1 > cols[cols.length - 1][1] + size));
      // 표라고 볼 만한지: 3줄 이상이고, 내용이 2줄 넘게 들어 있는 칸(세로줄)이 둘 이상.
      // 양쪽 맞춤 문단에서 넓은 띄어쓰기가 우연히 위아래로 맞는 경우를 거르기 위해, 본문과 같은 크기 글씨면 빈틈 줄이 3줄 이상이어야 한다.
      const linesPerCol = cols.map((c) => tableLines.filter((l) => l.items.some((it) => it.str.trim() && it.x + it.w / 2 >= c[0] - 0.5 && it.x + it.w / 2 <= c[1] + 0.5)).length);
      const isTable = tableLines.length >= 3 && linesPerCol.filter((n) => n >= 2).length >= 2 && (size < bodySize * 0.97 || multiCount >= 3);
      if (!isTable) {
        i++;
        continue;
      }
      // 칸마다 조각 모으기
      const perCol: Line[][] = cols.map(() => []);
      for (const l of tableLines) {
        for (const orig of parts.get(l) ?? []) inTable.add(orig);
        if (!multi(l) && crosses(l)) {
          // 여러 칸에 걸친 줄(가운데 제목 등)은 그 줄 하나를 한 칸으로
          cells.push({ lines: [l], x0: l.x0, x1: l.x1, size: l.size, font: lineFont(l), cell: true });
          continue;
        }
        // 띄어쓰기 정도로 붙어 있는 조각들(한 칸의 글)은 함께 움직인다: 덩어리가 시작하는 칸에 넣는다.
        // (조각마다 따로 나누면 "Algorithmic thinking"처럼 칸 경계를 살짝 넘은 글의 뒷말이 옆 칸으로 가 버린다)
        const groups: Item[][] = [];
        for (const it of l.items) {
          if (!it.str.trim()) continue;
          const g = groups[groups.length - 1];
          const prev = g?.[g.length - 1];
          if (prev && inkSpan(it)[0] - inkSpan(prev)[1] < l.size * 0.7) g.push(it);
          else groups.push([it]);
        }
        const byCol: Item[][] = cols.map(() => []);
        for (const g of groups) {
          const start = inkSpan(g[0])[0];
          let ci = cols.findIndex((c) => start >= c[0] - 0.5 && start <= c[1] + 0.5);
          if (ci < 0) ci = Math.max(0, cols.filter((c) => c[0] <= start).length - 1); // 빈 띠 안에서 시작하면 왼쪽 칸
          byCol[ci].push(...g);
        }
        byCol.forEach((its, ci) => {
          if (!its.length) return;
          perCol[ci].push({ items: its, x0: Math.min(...its.map((t) => t.x)), x1: Math.max(...its.map((t) => t.x + t.w)), y: l.y, size: Math.max(...its.map((t) => t.size)) });
        });
      }
      // 같은 칸 안에서 위아래로 이어지는 조각은 한 칸 글로 합친다 (칸 안 줄바꿈): 다음 줄이 소문자로 시작하거나
      // 앞 줄이 이어지는 말(하이픈·쉼표·and·of 등)로 끝날 때만. 아니면 새 칸(표의 다음 행)으로 본다.
      perCol.forEach((frags, ci) => {
        let cur: RawBlock | null = null;
        for (const f of frags) {
          const text = f.items.map((t) => t.str).join(' ').trim();
          const prev = cur ? cur.lines[cur.lines.length - 1] : null;
          const prevText = prev ? prev.items.map((t) => t.str).join(' ').trim() : '';
          const joins = !!cur && !!prev && prev.y - f.y < f.size * 1.8 && (/^[a-z(]/.test(text) || CONTINUES.test(prevText));
          if (joins && cur) {
            cur.lines.push(f);
            cur.x0 = Math.min(cur.x0, f.x0);
            cur.x1 = Math.max(cur.x1, f.x1);
          } else {
            // 칸 오른쪽 끝까지 쓰되, 글자가 칸 경계를 넘었으면 글자 끝까지 (원문이 덜 덮이지 않게)
            cur = { lines: [f], x0: f.x0, x1: Math.max(cols[ci][1], f.x1), size: f.size, font: lineFont(f), cell: true };
            cells.push(cur);
          }
        }
      });
      i = end + 1;
    }
    // 표가 아닌 줄: 같은 높이의 조각을 한 줄로 합쳐 넘긴다. 따로 두면 한 줄의 앞부분(예: "CONTACT 이름")이
    // 아랫줄과 한 문단으로 묶여, 같은 줄의 나머지 조각(전자우편 등)과 덮는 영역이 겹친다.
    for (const r of ls) if (!(parts.get(r) ?? []).some((l) => inTable.has(l))) rest.push(r);
  }
  return { rest, cells };
}

/**
 * 칸이 한 글자 조각으로 붙어 나와 빈틈으로 나눌 수 없는 표(예: "Abstraction 3 .86")는 문단으로 묶이면
 * 행이 섞여 버린다. 따로 떨어진 숫자가 2개 이상인 줄이 대부분인 블록은 표의 행으로 보고 줄마다 나눈다.
 */
function splitNumberRows(blocks: RawBlock[]): RawBlock[] {
  const nums = (l: Line) => (l.items.map((i) => i.str).join(' ').match(/(?:^|\s)[-‒–−]?\d*\.?\d+%?(?=\s|$)/g) ?? []).length;
  return blocks.flatMap((b) => {
    if (b.lines.length < 2 || b.lines.filter((l) => nums(l) >= 2).length < b.lines.length * 0.6) return [b];
    return b.lines.map((l): RawBlock => ({ lines: [l], x0: l.x0, x1: l.x1, size: l.size, font: lineFont(l), cell: true }));
  });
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
  // 표 머리의 통계 기호(M, SD, N, t, p, F, df, r, α …)만 있는 칸은 번역할 것이 없다
  if (/^(?:(?:M|SD|SE|N|n|t|p|F|df|r|R2|R²|β|α|η2|η²|d|Mdn|IQR|CI|OR|Sig\.?|χ2|χ²)[\s,]*)+$/.test(t)) return 'math';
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
    // 표는 칸 단위로, 나머지는 문단 단위로 묶는다
    const { rest, cells } = findTables(toLines(items), vx0 + W / 2, median(items.map((i) => i.size)));
    const raw = [...splitNumberRows(toBlocks(rest)), ...cells];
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
      return b.lines[0].y - a.lines[0].y || a.x0 - b.x0;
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
      // 표 칸은 행 간격이 좁아 위아래 칸과 덮는 영역이 겹치지 않게 글자 높이에 꼭 맞춘다
      const top = b.lines[0].y + b.size * (b.cell ? 0.8 : 0.9);
      const bottom = b.lines[b.lines.length - 1].y - b.size * (b.cell ? 0.22 : 0.28);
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
      blocks.push({ id, x0: b.x0, y0: bottom, x1: b.x1, y1: top, size: b.size, sentences, skip, bg: skip ? undefined : sampleBg(b.x0, bottom, b.x1, top), ...(b.cell ? { cell: true } : {}) });
    });
    // 행 간격이 아주 좁은 표: 위아래 칸 영역이 겹치면 가운데에서 나눈다 (한 칸을 덮을 때 이웃 칸 글자를 지우지 않게)
    const cellsOnPage = blocks.filter((b) => b.cell);
    for (const a of cellsOnPage)
      for (const c of cellsOnPage) {
        if (a === c || a.y1 <= c.y1) continue; // a가 위
        const xo = Math.min(a.x1, c.x1) - Math.max(a.x0, c.x0);
        if (xo > 0 && a.y0 < c.y1) {
          const m = (a.y0 + c.y1) / 2;
          a.y0 = m;
          c.y1 = m;
        }
      }
    pages.push({ page: p, view: [vx0, vy0, vx1, vy1], blocks });
    page.cleanup();
  }
  return pages;
}

// ---- MD 변환용 배치(레이아웃) 추출 ----
// 번역용 추출과 같은 줄·블록·표 찾기를 쓰되, 배경색을 알려고 쪽을 그리는 일은 하지 않는다 (빠르고 가볍게).

/** 쪽 위 글 덩어리 하나 (좌표는 PDF 단위, y는 위로 갈수록 큼) */
export interface LayoutBlock {
  text: string;
  size: number;
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  lines: number;
  /** 대표 글꼴 이름 (본문과 다른 글꼴의 짧은 줄 = 소제목 후보) */
  font: string;
  /** 표의 한 칸 */
  cell?: boolean;
}

export interface LayoutPage {
  page: number;
  /** [x0, y0, x1, y1] */
  view: [number, number, number, number];
  blocks: LayoutBlock[];
}

/** 블록 글자: 줄 끝 하이픈은 이어 붙이고, 줄과 줄·조각 사이에는 띄어쓰기를 넣는다 */
function blockText(b: RawBlock): string {
  let out = '';
  b.lines.forEach((l, li) => {
    if (li > 0) {
      const prevItem = b.lines[li - 1].items[b.lines[li - 1].items.length - 1];
      const next = l.items[0]?.str ?? '';
      if (/[A-Za-z]-$/.test(out) && /^[a-z]/.test(next)) out = out.slice(0, -1);
      // 한글은 낱말 가운데에서도 줄이 바뀐다 (글자 단위 줄바꿈). 줄 끝에 띄어쓰기가 없으면 붙여 쓴다
      // (단, 앞 줄이 조사·어미(는·은·을·를·의·에·와·과·며)로 끝나거나 다음 줄이 '및·등'으로 시작하면 낱말 경계로 보고 띄운다)
      else if (!(/[가-힣]$/.test(out) && /^[가-힣]/.test(next) && !/\s$/.test(prevItem?.str ?? '') && !/[는은을를의에와과며]$/.test(out) && !/^(및|등|또는)/.test(next))) out += ' ';
    }
    l.items.forEach((it, ii) => {
      if (ii > 0) {
        const prev = l.items[ii - 1];
        const gap = it.x - (prev.x + prev.w);
        if (gap > it.size * 0.15 && !/\s$/.test(prev.str) && !/^\s/.test(it.str)) out += ' ';
      }
      out += it.str.replace(/[-�]/g, '•');
    });
  });
  return out.replace(/\s+/g, ' ').trim();
}

export async function extractLayout(pdf: PDFDocumentProxy, onPage?: (page: number, total: number) => void): Promise<LayoutPage[]> {
  const pages: LayoutPage[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    onPage?.(p, pdf.numPages);
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const [vx0, vy0, vx1, vy1] = vp.viewBox as [number, number, number, number];
    const content = await page.getTextContent();
    const items: Item[] = [];
    for (const raw of content.items as any[]) {
      if (!('str' in raw) || !raw.str) continue;
      const t = raw.transform as number[];
      const size = Math.hypot(t[2], t[3]) || Math.abs(t[3]) || raw.height || 10;
      if (Math.abs(t[1]) > 0.01) continue; // 회전된 글자(세로 여백 문구 등)는 제외
      items.push({ str: raw.str, x: t[4], y: t[5], w: raw.width, size, font: String(raw.fontName ?? '') });
    }
    const { rest, cells } = findTables(toLines(items), vx0 + (vx1 - vx0) / 2, median(items.map((i) => i.size)));
    const blocks = [...splitNumberRows(toBlocks(rest)), ...cells]
      .map((b): LayoutBlock => ({
        text: blockText(b),
        size: b.size,
        x0: b.x0,
        x1: b.x1,
        top: b.lines[0].y + b.size * 0.85,
        bottom: b.lines[b.lines.length - 1].y - b.size * 0.25,
        lines: b.lines.length,
        font: b.font,
        ...(b.cell ? { cell: true } : {}),
      }))
      .filter((b) => b.text);
    pages.push({ page: p, view: [vx0, vy0, vx1, vy1], blocks });
    page.cleanup();
  }
  return pages;
}
