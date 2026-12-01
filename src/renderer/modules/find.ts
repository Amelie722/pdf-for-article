// 본문에서 찾기 (Ctrl+F): 열어 둔 문서의 모든 쪽에서 찾아 표시하고, 하나씩 옮겨 다닌다.
// - 찾기는 PDF의 글자 정보로 하므로 아직 화면에 그리지 않은 쪽도 세고 이동할 수 있다 (계산은 textfind.ts)
// - 표시 위치는 쪽 대비 비율(%). 글자 층이 있는 쪽은 실제 글자 위치로, 아직 없는 쪽은 글자 정보로 어림했다가 층이 생기면 다시 그린다
// - 나란히 보기에서는 선택된 창(원문·한국어)에서 찾는다. 번역문에 덮여 안 보이는 원문은 찾지 않는다
// - 뒤로 가기에는 찾기를 시작한 자리만 한 번 남긴다
import { Util } from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { NormRect } from '../../shared/types';
import { buildIndex, findMatches, isCovered, isSearchable, rangeRects, type Cover, type TextIndex, type TextMatch } from '../textfind';
import { el } from '../ui';
import { mergeRects } from './annotations';
import type { RendererContext, RendererModule } from './types';
import type { PageView, PdfViewer } from './viewer';

interface Geometry {
  str: string;
  /** 쪽 왼쪽 위 기준 좌표(배율 1)로 바꾸는 행렬과, 글자 방향 길이·글자 높이 */
  tx: number[];
  width: number;
  height: number;
}

interface PageText {
  index: TextIndex;
  items: Geometry[];
  w: number;
  h: number;
}

interface DocText {
  pages: PageText[];
  /** 글자를 읽지 못했거나 글자가 없는 쪽 */
  empty: number;
  /** 비교할 수 있는 글자가 하나라도 있는지 */
  hasText: boolean;
}

interface Hit {
  page: number;
  match: TextMatch;
}

/** 조각의 [start, end) 글자가 차지하는 자리 (글자 폭은 고르다고 보고 어림) */
function approxRect(g: Geometry, start: number, end: number, w: number, h: number): NormRect {
  const n = g.str.length || 1;
  const along = Math.hypot(g.tx[0], g.tx[1]) || 1;
  const across = Math.hypot(g.tx[2], g.tx[3]) || 1;
  const [ux, uy] = [g.tx[0] / along, g.tx[1] / along];
  const [vx, vy] = [g.tx[2] / across, g.tx[3] / across];
  const xs: number[] = [];
  const ys: number[] = [];
  for (const a of [(g.width * start) / n, (g.width * end) / n])
    for (const b of [-0.22 * g.height, 0.88 * g.height]) {
      xs.push(g.tx[4] + ux * a + vx * b);
      ys.push(g.tx[5] + uy * a + vy * b);
    }
  const [x0, y0] = [Math.min(...xs), Math.min(...ys)];
  return { x: x0 / w, y: y0 / h, w: (Math.max(...xs) - x0) / w, h: (Math.max(...ys) - y0) / h };
}

async function readPage(pdf: PDFDocumentProxy, page: number, covers: Cover[]): Promise<PageText> {
  const p = await pdf.getPage(page);
  const vp = p.getViewport({ scale: 1 });
  const content = await p.getTextContent();
  const items: Geometry[] = [];
  const pieces = [];
  for (const it of content.items) {
    if (!('str' in it)) continue;
    const tx = Util.transform(vp.transform, it.transform) as number[];
    const g: Geometry = { str: it.str, tx, width: it.width, height: Math.hypot(tx[2], tx[3]) || it.height };
    items.push(g);
    const r = covers.length && it.str.trim() ? approxRect(g, 0, it.str.length, vp.width, vp.height) : null;
    pieces.push({ str: it.str, eol: it.hasEOL, hidden: !!r && isCovered(it.str, r.x + r.w / 2, r.y + r.h / 2, covers) });
  }
  return { index: buildIndex(pieces), items, w: vp.width, h: vp.height };
}

export const findModule: RendererModule = {
  id: 'find',
  setup(ctx: RendererContext) {
    const { bus, viewer, koViewer } = ctx;
    const bar = document.getElementById('find-bar')!;
    const input = bar.querySelector<HTMLInputElement>('[name=find]')!;
    const countEl = bar.querySelector<HTMLElement>('.find-count')!;
    const paneEl = bar.querySelector<HTMLElement>('.find-pane')!;
    const prevBtn = bar.querySelector<HTMLButtonElement>('[data-find=prev]')!;
    const nextBtn = bar.querySelector<HTMLButtonElement>('[data-find=next]')!;

    /** 읽어 둔 본문 (문서를 닫으면 저절로 버려진다) */
    const cache = new WeakMap<PDFDocumentProxy, Promise<DocText>>();
    let covers: Cover[] = [];
    let target: PdfViewer = viewer;
    let text: DocText | null = null;
    let hits: Hit[] = [];
    let byPage = new Map<number, number[]>();
    let current = -1;
    /** 지금 결과로 아직 화면을 옮기지 않음 (창을 바꿔 다시 찾은 직후): 첫 '다음'은 건너뛰지 말고 이 결과로 */
    let unvisited = false;
    /** 지금 결과를 만든 찾을 말 */
    let searched = '';
    /** 찾기가 겹칠 때 마지막 것만 살린다 */
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** 표시를 그린 쪽 → 무엇으로 그렸는지 */
    const drawn = new Map<number, 'approx' | 'exact'>();
    /** 찾기를 시작한 자리: 글자를 고쳐 쓰는 동안 여기서부터 찾는다. null이면 지금 보는 자리 */
    let origin: { page: number; y: number } | null = null;
    /** 이번 찾기에서 떠나는 자리를 뒤로 가기에 남겼는지 */
    let recorded = false;

    const isOpen = () => !bar.hidden;

    const readDoc = (v: PdfViewer, pdf: PDFDocumentProxy): Promise<DocText> => {
      let job = cache.get(pdf);
      if (!job) {
        const mine = v === koViewer ? covers : [];
        job = (async () => {
          const pages: PageText[] = [];
          let empty = 0;
          for (let i = 1; i <= pdf.numPages; i++) {
            if (v.pdf !== pdf) throw new Error('문서가 닫혔습니다');
            if (isOpen() && target === v && i % 10 === 0) countEl.textContent = `본문 읽는 중 ${i}/${pdf.numPages}`;
            let pt: PageText;
            try {
              pt = await readPage(pdf, i, mine.filter((c) => c.page === i));
            } catch (err) {
              if (v.pdf !== pdf) throw err;
              console.warn('[find] 쪽 글자를 읽지 못함', i, err);
              pt = { index: buildIndex([]), items: [], w: 1, h: 1 };
            }
            if (!pt.index.hay.length) empty++;
            pages.push(pt);
          }
          return { pages, empty, hasText: empty < pages.length };
        })();
        cache.set(pdf, job);
        job.catch(() => cache.delete(pdf));
      }
      return job;
    };

    // ---- 표시 ----
    /** 찾은 곳의 자리. 글자 층이 있으면 실제 글자 위치, 없으면 어림 */
    const rectsOf = (page: PageView, match: TextMatch, box: DOMRect | null): NormRect[] => {
      const pt = text?.pages[page.index - 1];
      if (!pt) return [];
      const rects = match.spans.flatMap((s) => {
        const g = pt.items[s.item];
        const node = page.textDivs?.[s.item]?.firstChild;
        if (box && node instanceof Text && node.data === g.str) {
          const range = document.createRange();
          range.setStart(node, s.start);
          range.setEnd(node, s.end);
          const exact = rangeRects(range, box);
          if (exact.length) return exact;
        }
        return [approxRect(g, s.start, s.end, pt.w, pt.h)];
      });
      return mergeRects(rects);
    };

    const draw = (page: PageView) => {
      const list = byPage.get(page.index);
      const mode = page.textDivs ? 'exact' : 'approx';
      if (!list || drawn.get(page.index) === mode) return;
      const box = page.div.getBoundingClientRect();
      if (!box.width) return; // 숨겨진 창
      // 위치를 모두 읽은 뒤 한꺼번에 넣는다 (번갈아 하면 매번 화면 배치를 다시 계산해 느려짐)
      const marks = list.flatMap((hit) => rectsOf(page, hits[hit].match, mode === 'exact' ? box : null).map((r) => ({ hit, r })));
      page.div.querySelector('.find-layer')?.remove();
      const layer = el('div', { class: 'find-layer' });
      for (const { hit, r } of marks) {
        const d = el('div', { class: `find-hit${hit === current ? ' current' : ''}`, 'data-hit': String(hit) });
        d.style.cssText = `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%`;
        layer.appendChild(d);
      }
      page.textLayer.before(layer);
      drawn.set(page.index, mode);
    };

    /** 화면에 보이는 쪽과 그 앞뒤만 그린다 (흔한 글자를 찾아도 느려지지 않게). 나머지는 스크롤해 가면 그린다 */
    const drawVisible = () => {
      if (!hits.length) return;
      const c = target.container;
      const [top, bottom] = [c.scrollTop - c.clientHeight, c.scrollTop + c.clientHeight * 2];
      for (const p of target.pages) if (p.div.offsetTop < bottom && p.div.offsetTop + p.div.offsetHeight > top) draw(p);
    };
    let frame = 0;
    const scheduleDraw = () => {
      if (!isOpen() || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        drawVisible();
      });
    };

    const clearMarks = () => {
      for (const v of [viewer, koViewer]) v.container.querySelectorAll('.find-layer').forEach((x) => x.remove());
      drawn.clear();
    };

    // ---- 상태 글 ----
    const showStatus = () => {
      const split = document.body.dataset.split;
      paneEl.hidden = !koViewer.pdf;
      paneEl.textContent = target === koViewer ? '한국어에서' : '원문에서';
      paneEl.title = split === 'both' ? '지금 찾는 창. 다른 창을 누르면 그 창에서 찾습니다' : '지금 찾는 창';
      prevBtn.disabled = nextBtn.disabled = !hits.length;
      bar.classList.remove('none');
      if (text && !text.hasText) {
        countEl.textContent = '글자가 없는 PDF(스캔본 등)라 찾을 수 없어요';
        bar.classList.add('none');
      } else if (!searched) {
        countEl.textContent = '';
      } else if (!hits.length) {
        countEl.textContent = `찾는 글자가 없어요${text?.empty ? ` (글자가 없는 ${text.empty}쪽은 찾지 못함)` : ''}`;
        bar.classList.add('none');
      } else {
        countEl.textContent = `${current + 1}/${hits.length}`;
      }
    };

    // ---- 이동 ----
    const here = () => {
      const page = target.currentPage();
      const div = target.pages[page - 1]?.div;
      return { page, y: div ? Math.max(0, (target.container.scrollTop - div.offsetTop) / Math.max(1, div.offsetHeight)) : 0 };
    };

    const goTo = (i: number) => {
      current = i;
      unvisited = false;
      const hit = hits[i];
      const page = target.pages[hit.page - 1];
      if (!page) return;
      const rects = rectsOf(page, hit.match, page.textDivs ? page.div.getBoundingClientRect() : null);
      const r = rects[0];
      const c = target.container;
      if (r) {
        const top = page.div.offsetTop + r.y * page.div.offsetHeight;
        const left = page.div.offsetLeft + r.x * page.div.offsetWidth;
        const right = left + r.w * page.div.offsetWidth;
        // 위쪽은 찾기 막대에 가리지 않게 넉넉히
        const inY = top > c.scrollTop + 70 && top + r.h * page.div.offsetHeight < c.scrollTop + c.clientHeight - 20;
        const inX = left >= c.scrollLeft && right <= c.scrollLeft + c.clientWidth;
        if (!inY || !inX) {
          if (!recorded) {
            bus.emit('nav:record', undefined);
            recorded = true;
          }
          // 부드러운 스크롤은 빠르게 넘길 때 중간에 끊기므로 바로 옮긴다
          if (!inY) c.scrollTop = Math.max(0, top - c.clientHeight * 0.35);
          if (!inX) c.scrollLeft = Math.max(0, left - c.clientWidth * 0.3);
        }
      }
      drawVisible();
      c.querySelectorAll<HTMLElement>('.find-hit').forEach((d) => d.classList.toggle('current', Number(d.dataset.hit) === i));
      showStatus();
    };

    const step = (delta: number) => {
      if (!hits.length) return;
      if (unvisited && delta > 0) goTo(current);
      else goTo((current + delta + hits.length) % hits.length);
    };

    /** 찾기. move: 찾은 곳으로 화면을 옮길지 (번역본이 새로 불러와졌을 때는 보던 곳 그대로) */
    const run = async (move = true) => {
      if (timer) clearTimeout(timer);
      timer = null;
      const gen = ++generation;
      clearMarks();
      target = ctx.activeViewer();
      hits = [];
      byPage = new Map();
      current = -1;
      text = null;
      const query = input.value;
      searched = '';
      const pdf = target.pdf;
      showStatus();
      if (!pdf) return;
      const from = (move && origin) || here();
      if (move) origin = from;
      countEl.textContent = '본문 읽는 중…';
      let doc: DocText;
      try {
        doc = await readDoc(target, pdf);
      } catch (err) {
        if (gen !== generation) return;
        console.warn('[find] 본문을 읽지 못함', err);
        countEl.textContent = '본문을 읽지 못했어요';
        return;
      }
      if (gen !== generation || !isOpen() || target.pdf !== pdf) return;
      text = doc;
      if (!isSearchable(query)) return showStatus();
      searched = query;
      doc.pages.forEach((pt, k) => {
        for (const match of findMatches(pt.index, query)) {
          if (!byPage.has(k + 1)) byPage.set(k + 1, []);
          byPage.get(k + 1)!.push(hits.length);
          hits.push({ page: k + 1, match });
        }
      });
      if (!hits.length) return showStatus();
      // 시작한 자리 다음의 첫 결과부터 (끝까지 없으면 처음으로)
      const start = hits.findIndex((h) => {
        if (h.page !== from.page) return h.page > from.page;
        const page = target.pages[h.page - 1];
        return !!page && (rectsOf(page, h.match, null)[0]?.y ?? 0) >= from.y;
      });
      current = Math.max(0, start);
      if (move) goTo(current);
      else {
        unvisited = true;
        drawVisible();
        showStatus();
      }
    };

    const open = () => {
      if (document.body.dataset.view !== 'reader' || document.querySelector('dialog:modal')) return;
      if (!document.getElementById('compare')!.hidden || !document.getElementById('collection')!.hidden) return;
      if (!isOpen()) {
        bar.hidden = false;
        origin = null;
        recorded = false;
        void run();
      }
      input.focus();
      input.select();
    };

    const close = () => {
      if (!isOpen()) return;
      generation++;
      if (timer) clearTimeout(timer);
      timer = null;
      bar.hidden = true;
      clearMarks();
      hits = [];
      byPage = new Map();
      current = -1;
      text = null;
      searched = '';
      input.blur();
    };

    // ---- 조작 ----
    const later = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void run(), 150);
    };
    input.addEventListener('input', later);
    // 한글 조합이 끝나면 완성된 글자로 바로 찾는다
    input.addEventListener('compositionend', later);
    bar.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === 'Enter' && e.target === input) {
        // 한글을 조합하는 중의 Enter는 글자를 확정하는 것이라 다음으로 넘기지 않는다
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        if (timer || (input.value !== searched && isSearchable(input.value))) void run();
        else step(e.shiftKey ? -1 : 1);
      }
    });
    prevBtn.addEventListener('click', () => step(-1));
    nextBtn.addEventListener('click', () => step(1));
    bar.querySelector('[data-find=close]')!.addEventListener('click', close);
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.code === 'KeyF' || e.key.toLowerCase() === 'f') && document.body.dataset.view === 'reader') {
        e.preventDefault();
        open();
        return;
      }
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
      const other = document.querySelector('dialog[open], #compare:not([hidden]), #collection:not([hidden])');
      if (e.key === 'Escape' && !typing && !other) close();
    });
    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'find') open();
    });

    for (const v of [viewer, koViewer]) {
      v.container.addEventListener('scroll', scheduleDraw, { passive: true });
      // 손으로 움직였으면 다음에 찾을 말을 바꿀 때 그 자리부터 찾는다
      for (const type of ['wheel', 'pointerdown'] as const) v.container.addEventListener(type, () => (origin = null), { passive: true });
      v.onTextLayer((p) => {
        if (isOpen() && v === target && byPage.has(p.index) && p.div.isConnected) scheduleDraw();
      });
    }
    new ResizeObserver(scheduleDraw).observe(viewer.container);
    new ResizeObserver(scheduleDraw).observe(koViewer.container);

    // 다른 창(원문 ↔ 한국어)을 고르면 그 창에서 다시 찾는다. 보던 자리는 그대로
    bus.on('viewer:active', () => {
      if (!isOpen() || ctx.activeViewer() === target) return;
      origin = null;
      void run(false);
    });
    // 번역본이 새로 불러와지면(쪽 번역이 끝날 때마다) 새 내용으로 다시 찾는다
    bus.on('translation:loaded', (t) => {
      covers = t.covers;
      if (!isOpen()) return;
      if (ctx.activeViewer() === koViewer || target === koViewer) void run(false);
      else showStatus();
    });
    bus.on('translation:cleared', () => {
      covers = [];
      if (!isOpen()) return;
      if (target === koViewer) void run(false);
      else showStatus();
    });
    // 뒤로·앞으로 간 뒤에 다시 찾기 시작하면 그 자리를 새로 기록한다
    bus.on('nav:restored', () => {
      recorded = false;
      origin = null;
    });
    bus.on('document:opened', close);
    bus.on('document:closed', close);
  },
};
