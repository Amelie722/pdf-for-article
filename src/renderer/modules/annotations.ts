// 하이라이트·메모: 글자 선택 → 색 선택 또는 메모 → 저장, 페이지 위에 표시, 오른쪽 목록.
// 번역본이 열려 있으면 원문·번역 양쪽 보기 모두에서 쓸 수 있고, 한쪽에 만들면 다른 쪽 같은 문장에도 함께 만든다(연결 묶음).
import type { SentenceLink } from '../../shared/translation';
import type { Annotation, AnnotationSide, NormRect } from '../../shared/types';
import { el, escapeHtml, openNoteEditor, showSidebarTab } from '../ui';
import type { RendererContext, RendererModule } from './types';
import type { PageView, PdfViewer } from './viewer';

export const COLORS = [
  { id: 'yellow', value: '#ffd54f', label: '노랑' },
  { id: 'green', value: '#81c784', label: '초록' },
  { id: 'blue', value: '#64b5f6', label: '파랑' },
  { id: 'pink', value: '#f48fb1', label: '분홍' },
];

interface PageSelection {
  page: PageView;
  rects: NormRect[];
  text: string;
}

/** 같은 줄에 붙어 있는 사각형을 하나로 합친다. */
export function mergeRects(rects: NormRect[]): NormRect[] {
  const sorted = [...rects].sort((a, b) => a.y - b.y || a.x - b.x);
  const out: NormRect[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    const sameLine = last && Math.abs(last.y - r.y) < r.h * 0.5 && Math.abs(last.h - r.h) < r.h * 0.6;
    if (sameLine && r.x <= last.x + last.w + 0.01) {
      const right = Math.max(last.x + last.w, r.x + r.w);
      const top = Math.min(last.y, r.y);
      const bottom = Math.max(last.y + last.h, r.y + r.h);
      last.x = Math.min(last.x, r.x);
      last.w = right - last.x;
      last.y = top;
      last.h = bottom - top;
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

/** 줄바꿈 하이픈은 남기고(복합어 보호), 공백을 정리한다. */
const cleanText = (s: string) => s.replace(/-\n\s*/g, '-').replace(/\s+/g, ' ').trim();

/** 선택 범위의 글자. pdf.js는 줄 끝을 <br>로 표시하므로 공백으로 바꿔 단어가 붙지 않게 한다. */
function rangeText(r: Range): string {
  const frag = r.cloneContents();
  frag.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  return frag.textContent ?? '';
}

function readSelection(pages: PageView[]): PageSelection[] {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return [];
  const range = sel.getRangeAt(0);
  const result: PageSelection[] = [];
  for (const page of pages) {
    if (!range.intersectsNode(page.textLayer)) continue;
    // 이 페이지에 해당하는 부분만 잘라낸다
    const pr = document.createRange();
    pr.selectNodeContents(page.textLayer);
    if (range.compareBoundaryPoints(Range.START_TO_START, pr) > 0) pr.setStart(range.startContainer, range.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, pr) < 0) pr.setEnd(range.endContainer, range.endOffset);
    const box = page.div.getBoundingClientRect();
    const rects = Array.from(pr.getClientRects())
      .filter((r) => r.width > 1 && r.height > 1)
      .map((r) => ({
        x: (r.left - box.left) / box.width,
        y: (r.top - box.top) / box.height,
        w: r.width / box.width,
        h: r.height / box.height,
      }))
      .filter((r) => r.x >= -0.01 && r.y >= -0.01 && r.x < 1 && r.y < 1);
    const text = cleanText(rangeText(pr));
    if (rects.length && text) result.push({ page, rects: mergeRects(rects), text });
  }
  return result;
}

/** 두 사각형이 의미 있게 겹치는지 (선택이 문장의 일부만 덮어도 그 문장으로 본다) */
const overlaps = (a: NormRect, b: NormRect) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0.002 && h > Math.min(a.h, b.h) * 0.4;
};

const other = (s: AnnotationSide): AnnotationSide => (s === 'orig' ? 'ko' : 'orig');

export const annotationsModule: RendererModule = {
  id: 'annotations',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    const viewers: Record<AnnotationSide, PdfViewer> = { orig: ctx.viewer, ko: ctx.koViewer };
    let items: Annotation[] = [];
    let links: SentenceLink[] = [];
    const listEl = document.getElementById('annotation-list')!;
    const countEl = document.getElementById('annotation-count')!;
    const toolbar = document.getElementById('selection-toolbar')!;
    const sideOf = (a: Annotation): AnnotationSide => a.side ?? 'orig';

    // ---- 선택 도구막대 ----
    toolbar.innerHTML =
      COLORS.map(
        (c) => `<button class="swatch" data-color="${c.value}" title="${c.label} 하이라이트" style="background:${c.value}"></button>`,
      ).join('') +
      `<button class="note-btn" data-action="note" title="메모 남기기">메모</button>` +
      `<button class="ask-btn" data-action="ask" title="선택한 부분을 인용해 Claude에게 질문">Claude에게 묻기</button>`;
    toolbar.addEventListener('mousedown', (e) => e.preventDefault()); // 선택 유지

    let pending: PageSelection[] = [];
    let pendingSide: AnnotationSide = 'orig';
    const hideToolbar = () => {
      toolbar.hidden = true;
      pending = [];
    };

    for (const side of ['orig', 'ko'] as const) {
      const v = viewers[side];
      v.container.addEventListener('mouseup', () => {
        setTimeout(() => {
          pending = readSelection(v.pages);
          pendingSide = side;
          if (!pending.length) return hideToolbar();
          const r = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
          toolbar.hidden = false;
          const tw = toolbar.offsetWidth;
          toolbar.style.left = `${Math.max(8, Math.min(window.innerWidth - tw - 8, r.left + r.width / 2 - tw / 2))}px`;
          toolbar.style.top = `${r.bottom + 8 > window.innerHeight - 50 ? r.top - 48 : r.bottom + 8}px`;
        }, 0);
      });
      v.container.addEventListener('scroll', hideToolbar);
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hideToolbar();
    });

    /** 선택한 사각형과 겹치는 문장들 → 반대쪽 위치·글자 */
    const counterpart = (side: AnnotationSide, page: number, rects: NormRect[]) => {
      const hit = links.filter((l) => l.page === page && l[side].some((a) => rects.some((b) => overlaps(a, b))));
      const target = other(side);
      const outRects = hit.flatMap((l) => l[target]);
      return outRects.length ? { rects: mergeRects(outRects), text: hit.map((l) => (target === 'ko' ? l.koText : l.text)).join(' ') } : null;
    };

    const create = async (color: string, note: string) => {
      const doc = ctx.currentDoc();
      if (!doc) return;
      const sel = pending;
      const side = pendingSide;
      hideToolbar();
      window.getSelection()?.removeAllRanges();
      for (const s of sel) {
        const kind = note ? 'note' : 'highlight';
        const pair = links.length ? counterpart(side, s.page.index, s.rects) : null;
        const linkId = pair ? crypto.randomUUID() : null;
        await api.addAnnotation({ docId: doc.id, page: s.page.index, kind, color, text: s.text, note, rects: s.rects, side, linkId });
        if (pair) await api.addAnnotation({ docId: doc.id, page: s.page.index, kind, color, text: pair.text, note, rects: pair.rects, side: other(side), linkId });
      }
      bus.emit('annotations:changed', { docId: doc.id });
    };

    toolbar.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest('button');
      if (!btn) return;
      if (btn.dataset.color) return create(btn.dataset.color, '');
      if (btn.dataset.action === 'ask') {
        const sel = pending;
        hideToolbar();
        window.getSelection()?.removeAllRanges();
        if (sel.length) bus.emit('ask:quote', { text: sel.map((s) => s.text).join(' '), page: sel[0].page.index });
        return;
      }
      if (btn.dataset.action === 'note') {
        const sel = pending;
        const side = pendingSide;
        const quote = sel.map((s) => s.text).join(' ');
        hideToolbar();
        const note = await openNoteEditor({ quote, initial: '' });
        if (note !== null && note.trim()) {
          pending = sel;
          pendingSide = side;
          await create(COLORS[0].value, note.trim());
        }
      }
    });

    // ---- 페이지 위 하이라이트 ----
    const drawPage = (side: AnnotationSide) => (page: PageView) => {
      page.hlLayer.querySelectorAll('.hl:not(.hl-cite)').forEach((n) => n.remove());
      for (const a of items.filter((x) => x.page === page.index && sideOf(x) === side)) {
        a.rects.forEach((r, i) => {
          const d = el('div', { class: 'hl' + (a.kind === 'note' ? ' hl-note' : '') });
          d.dataset.id = a.id;
          d.style.cssText = `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;background:${a.color}`;
          if (a.kind === 'note' && i === 0) d.appendChild(el('span', { class: 'note-marker', title: a.note }, '✎'));
          page.hlLayer.appendChild(d);
        });
      }
    };
    viewers.orig.onPageCreated(drawPage('orig'));
    viewers.ko.onPageCreated(drawPage('ko'));
    const redraw = () => {
      for (const side of ['orig', 'ko'] as const) viewers[side].pages.forEach(drawPage(side));
    };

    /** 목록에 보이는 카드: 연결 묶음은 원문 쪽 하나만 */
    const cardItems = () => items.filter((a) => sideOf(a) === 'orig' || !a.linkId || !items.some((b) => b.linkId === a.linkId && sideOf(b) === 'orig'));
    const cardFor = (a: Annotation) => (a.linkId ? cardItems().find((c) => c.linkId === a.linkId) : a) ?? a;

    // 하이라이트 위를 클릭하면 목록에서 해당 항목을 보여준다
    for (const side of ['orig', 'ko'] as const) {
      const v = viewers[side];
      v.container.addEventListener('click', (e) => {
        if (!window.getSelection()?.isCollapsed) return;
        const pageDiv = (e.target as HTMLElement).closest('.page') as HTMLElement | null;
        if (!pageDiv) return;
        const page = v.pages[Number(pageDiv.dataset.page) - 1];
        const box = pageDiv.getBoundingClientRect();
        const px = (e.clientX - box.left) / box.width;
        const py = (e.clientY - box.top) / box.height;
        const hit = items.find(
          (a) => sideOf(a) === side && a.page === page.index && a.rects.some((r) => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h),
        );
        if (hit) focusCard(cardFor(hit).id);
      });
    }

    const focusCard = (id: string) => {
      showSidebarTab('notes');
      const card = listEl.querySelector<HTMLElement>(`[data-id="${id}"]`);
      if (!card) return;
      card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      card.classList.remove('flash');
      void card.offsetWidth;
      card.classList.add('flash');
    };

    // ---- 오른쪽 목록 ----
    const renderList = () => {
      const cards = cardItems();
      countEl.textContent = String(cards.length);
      if (!cards.length) {
        listEl.innerHTML = `<p class="empty">글자를 드래그해서 선택하면<br>하이라이트·메모를 남길 수 있습니다.</p>`;
        return;
      }
      listEl.innerHTML = cards
        .map((a) => {
          const pair = a.linkId ? items.find((b) => b.linkId === a.linkId && b.id !== a.id) : undefined;
          const tag = pair ? '<span class="side-tag" title="원문·번역 양쪽에 함께 표시됨">원문↔번역</span>' : sideOf(a) === 'ko' ? '<span class="side-tag">번역본</span>' : '';
          return `
        <article class="card" data-id="${a.id}" style="--c:${a.color}">
          <header><span class="page-tag">p.${a.page}</span>${a.kind === 'note' ? '<span class="kind-tag">메모</span>' : ''}${tag}
            <span class="spacer"></span>
            ${COLORS.map((c) => `<button class="mini-swatch" data-act="color" data-color="${c.value}" style="background:${c.value}" title="${c.label}"></button>`).join('')}
            <button class="icon" data-act="edit" title="메모 편집">✎</button>
            <button class="icon" data-act="delete" title="삭제">🗑</button>
          </header>
          <blockquote>${escapeHtml(a.text)}</blockquote>
          ${pair && sideOf(pair) === 'ko' ? `<blockquote class="ko-quote">${escapeHtml(pair.text)}</blockquote>` : ''}
          ${a.note ? `<p class="note">${escapeHtml(a.note)}</p>` : ''}
        </article>`;
        })
        .join('');
    };

    listEl.addEventListener('click', async (e) => {
      const target = e.target as HTMLElement;
      const card = target.closest<HTMLElement>('.card');
      if (!card) return;
      const a = items.find((x) => x.id === card.dataset.id);
      if (!a) return;
      const act = target.closest<HTMLElement>('button')?.dataset.act;
      if (act === 'delete') {
        if (!confirm(a.linkId ? '이 항목을 원문·번역 양쪽에서 삭제할까요?' : '이 항목을 삭제할까요?')) return;
        await api.deleteAnnotation(a.id);
      } else if (act === 'color') {
        await api.updateAnnotation(a.id, { color: target.dataset.color! });
      } else if (act === 'edit') {
        const note = await openNoteEditor({ quote: a.text, initial: a.note });
        if (note === null) return;
        await api.updateAnnotation(a.id, { note: note.trim(), kind: note.trim() ? 'note' : 'highlight' });
      } else {
        const v = viewers[sideOf(a)];
        if (v.pdf && document.body.dataset.split !== (sideOf(a) === 'orig' ? 'ko' : 'orig')) v.scrollTo(a.page, a.rects[0]?.y ?? 0);
        else viewers.orig.scrollTo(a.page, a.rects[0]?.y ?? 0);
        return;
      }
      bus.emit('annotations:changed', { docId: a.docId });
    });

    const reload = async () => {
      const doc = ctx.currentDoc();
      items = doc ? await api.listAnnotations(doc.id) : [];
      renderList();
      redraw();
    };

    bus.on('document:opened', () => {
      links = [];
      void reload();
    });
    bus.on('document:closed', () => {
      links = [];
      void reload();
    });
    bus.on('translation:loaded', ({ docId, links: l }) => {
      if (ctx.currentDoc()?.id !== docId) return;
      links = l;
      redraw();
    });
    bus.on('translation:cleared', () => {
      links = [];
      void reload();
    });
    bus.on('annotations:changed', ({ docId }) => {
      if (ctx.currentDoc()?.id === docId) void reload();
    });
  },
};
