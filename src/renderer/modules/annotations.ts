// 하이라이트·메모: 글자 선택 → 색 선택 또는 메모 → 저장, 페이지 위에 표시, 오른쪽 목록.
// 번역본이 열려 있으면 원문·번역 양쪽 보기 모두에서 쓸 수 있고, 한쪽에 만들면 다른 쪽 같은 문장에도 함께 만든다(연결 묶음).
import type { SentenceLink } from '../../shared/translation';
import type { Annotation, AnnotationPatch, AnnotationSide, NewAnnotation, NormRect } from '../../shared/types';
import { colorLabel, el, escapeHtml, openNoteEditor, showSidebarTab } from '../ui';
import type { RendererContext, RendererModule } from './types';
import type { PageView, PdfViewer } from './viewer';

/** 하이라이트 없이 메모만 (밑줄·붙임 메모). 색을 칠하지 않는다 */
export const NO_FILL = 'none';
/** 쪽 위치에 붙인 메모(글자 선택 없음)인지 */
export const isPin = (a: { text: string; rects: NormRect[] }) => !a.text && a.rects.length === 1 && a.rects[0].w < 0.05;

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

    // ---- 실행 취소 / 다시 실행 (Ctrl+Z / Ctrl+Y) ----
    interface UndoStep {
      label: string;
      /** false: 하지 못함 (이유는 이미 알렸음) */
      undo(): Promise<void | boolean>;
      redo(): Promise<void | boolean>;
    }
    const undoStack: UndoStep[] = [];
    const redoStack: UndoStep[] = [];
    const pushUndo = (s: UndoStep) => {
      undoStack.push(s);
      if (undoStack.length > 100) undoStack.shift();
      redoStack.length = 0;
    };
    const snap = (a: Annotation): NewAnnotation => ({
      docId: a.docId,
      page: a.page,
      kind: a.kind,
      color: a.color,
      text: a.text,
      note: a.note,
      rects: a.rects,
      side: sideOf(a),
      linkId: a.linkId ?? null,
      ko: a.ko ?? '',
    });
    /** 만들어진 주석들 ↔ 지운 상태를 오가는 단계 */
    const createdStep = (label: string, created: Annotation[]): UndoStep => {
      const saved = created.map(snap);
      let ids = created.map((a) => a.id);
      return {
        label,
        undo: async () => {
          // 번역은 만든 뒤에 붙으므로, 지우기 직전의 것을 적어 두어야 다시 실행할 때 함께 돌아온다
          const now = created.length ? await api.listAnnotations(created[0].docId).catch(() => [] as Annotation[]) : [];
          ids.forEach((id, i) => {
            const cur = now.find((a) => a.id === id);
            if (cur) saved[i].ko = cur.ko;
          });
          for (const id of ids) await api.deleteAnnotation(id).catch(() => undefined);
        },
        redo: async () => {
          const again: Annotation[] = [];
          for (const s of saved) again.push(await api.addAnnotation(s));
          ids = again.map((a) => a.id);
          bus.emit('highlight:restored', { annotations: again });
        },
      };
    };
    const toast = (text: string) => {
      let t = document.getElementById('undo-toast');
      if (!t) {
        t = el('div', { id: 'undo-toast' });
        document.body.appendChild(t);
      }
      t.textContent = text;
      t.classList.add('show');
      clearTimeout((t as any)._timer);
      (t as any)._timer = setTimeout(() => t!.classList.remove('show'), 1800);
    };
    const runUndo = async (redo: boolean) => {
      const from = redo ? redoStack : undoStack;
      const to = redo ? undoStack : redoStack;
      const step = from.pop();
      if (!step) return toast(redo ? '다시 실행할 작업이 없습니다' : '실행 취소할 작업이 없습니다');
      if ((await (redo ? step.redo() : step.undo())) === false) return;
      to.push(step);
      toast(`${redo ? '다시 실행' : '실행 취소'}: ${step.label}`);
      const doc = ctx.currentDoc();
      if (doc) bus.emit('annotations:changed', { docId: doc.id });
    };
    const isTyping = (t: EventTarget | null) =>
      t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    document.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || isTyping(e.target) || document.querySelector('dialog[open]')) return;
      if (!ctx.currentDoc()) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault();
        void runUndo(false);
      } else if (k === 'y' || (k === 'z' && e.shiftKey)) {
        e.preventDefault();
        void runUndo(true);
      }
    });
    window.addEventListener('app:command', (e) => {
      const cmd = (e as CustomEvent).detail;
      if (cmd === 'undo') void runUndo(false);
      if (cmd === 'redo') void runUndo(true);
    });
    bus.on('annotations:created', ({ annotations, label }) => pushUndo(createdStep(label, annotations)));
    bus.on('undo:push', pushUndo);

    // ---- 선택 도구막대 ----
    // 색마다 뜻(핵심·방법·인용할 것·의문 등)을 함께 보여 준다. 뜻은 설정에서 바꿀 수 있다.
    const buildToolbar = () => {
      toolbar.innerHTML =
        COLORS.map(
          (c) =>
            `<button class="swatch-lbl" data-color="${c.value}" title="${escapeHtml(colorLabel(c.value, c.label))}(으)로 칠하기"><i style="background:${c.value}"></i>${escapeHtml(colorLabel(c.value, c.label))}</button>`,
        ).join('') +
        `<span class="tb-sep"></span>` +
        `<button class="note-btn" data-action="note" title="노란색으로 칠하고 메모 남기기">칠하고 메모</button>` +
        `<button class="note-btn" data-action="note-only" title="칠하지 않고 메모만 (점선 밑줄로 표시)">메모만</button>` +
        `<button class="note-btn ko-btn" data-action="ko" title="하이라이트하지 않고 번역만 보기">번역</button>` +
        `<button class="ask-btn" data-action="ask" title="선택한 부분을 인용해 Claude에게 질문">Claude에게 묻기</button>`;
    };
    buildToolbar();
    window.addEventListener('app:color-labels', () => {
      buildToolbar();
      if (ctx.currentDoc()) renderList();
    });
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
          toolbar.dataset.side = side; // 번역본 쪽에서는 [번역]을 숨긴다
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

    /** docId: 글자를 선택했을 때의 문서. 메모를 쓰는 사이에 다른 문서가 열려도 원래 문서에 남긴다 */
    const create = async (color: string, note: string, docId = ctx.currentDoc()?.id) => {
      if (!docId) return;
      const same = ctx.currentDoc()?.id === docId;
      const sel = pending;
      const side = pendingSide;
      hideToolbar();
      window.getSelection()?.removeAllRanges();
      const made: Annotation[] = [];
      for (const s of sel) {
        const kind = note ? 'note' : 'highlight';
        const pair = same && links.length ? counterpart(side, s.page.index, s.rects) : null;
        const linkId = pair ? crypto.randomUUID() : null;
        made.push(await api.addAnnotation({ docId, page: s.page.index, kind, color, text: s.text, note, rects: s.rects, side, linkId }));
        if (pair) made.push(await api.addAnnotation({ docId, page: s.page.index, kind, color, text: pair.text, note, rects: pair.rects, side: other(side), linkId, ko: side === 'ko' ? s.text : '' }));
      }
      if (ctx.currentDoc()?.id === docId) pushUndo(createdStep(note ? '메모 추가' : '하이라이트 추가', made));
      bus.emit('annotations:changed', { docId });
      // 번역은 칠한 뒤에 따로 (번역본 쪽에 칠한 것은 이미 한국어)
      if (side === 'orig') bus.emit('highlight:made', { docId, annotations: made.filter((a) => a.side !== 'ko') });
    };

    toolbar.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest('button');
      if (!btn) return;
      if (btn.dataset.color) return create(btn.dataset.color, '');
      if (btn.dataset.action === 'ko') {
        const parts = pending.map((s) => ({ page: s.page.index, text: s.text, rects: s.rects }));
        const docId = ctx.currentDoc()?.id;
        hideToolbar();
        window.getSelection()?.removeAllRanges();
        if (docId && parts.length) bus.emit('selection:translate', { docId, parts });
        return;
      }
      if (btn.dataset.action === 'ask') {
        const sel = pending;
        hideToolbar();
        window.getSelection()?.removeAllRanges();
        if (sel.length) bus.emit('ask:quote', { text: sel.map((s) => s.text).join(' '), page: sel[0].page.index });
        return;
      }
      if (btn.dataset.action === 'note' || btn.dataset.action === 'note-only') {
        const sel = pending;
        const side = pendingSide;
        const quote = sel.map((s) => s.text).join(' ');
        const docId = ctx.currentDoc()?.id;
        hideToolbar();
        const note = await openNoteEditor({ quote, initial: '' });
        if (note !== null && note.trim()) {
          pending = sel;
          pendingSide = side;
          await create(btn.dataset.action === 'note-only' ? NO_FILL : COLORS[0].value, note.trim(), docId);
        }
      }
    });

    // ---- 페이지 위 하이라이트 ----
    const drawPage = (side: AnnotationSide) => (page: PageView) => {
      page.hlLayer.querySelectorAll('.hl:not(.hl-cite), .hl-pin').forEach((n) => n.remove());
      for (const a of items.filter((x) => x.page === page.index && sideOf(x) === side)) {
        if (isPin(a)) {
          const r = a.rects[0];
          const d = el('div', { class: 'hl-pin', title: a.note }, '📝');
          d.dataset.id = a.id;
          d.style.cssText = `left:${r.x * 100}%;top:${r.y * 100}%`;
          page.hlLayer.appendChild(d);
          continue;
        }
        const noFill = a.color === NO_FILL;
        a.rects.forEach((r, i) => {
          const d = el('div', { class: 'hl' + (noFill ? ' hl-noteonly' : a.kind === 'note' ? ' hl-note' : '') });
          d.dataset.id = a.id;
          d.style.cssText = `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;${noFill ? '' : `background:${a.color}`}`;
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

    // ---- 쪽 아무 곳이나 우클릭 → 여기에 메모 (글자 선택·하이라이트 없이) ----
    const pinMenu = el('div', { class: 'pin-menu', hidden: '' });
    pinMenu.innerHTML = '<button data-act="pin">📝 여기에 메모</button>';
    document.body.appendChild(pinMenu);
    let pinAt: { side: AnnotationSide; page: PageView; x: number; y: number } | null = null;
    const hidePinMenu = () => {
      pinMenu.hidden = true;
      pinAt = null;
    };
    for (const side of ['orig', 'ko'] as const) {
      const v = viewers[side];
      v.container.addEventListener('contextmenu', (e) => {
        const pageDiv = (e.target as HTMLElement).closest<HTMLElement>('.page');
        if (!pageDiv || !ctx.currentDoc()) return;
        e.preventDefault();
        const page = v.pages[Number(pageDiv.dataset.page) - 1];
        const box = pageDiv.getBoundingClientRect();
        pinAt = { side, page, x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height };
        pinMenu.hidden = false;
        pinMenu.style.left = `${Math.min(e.clientX, window.innerWidth - 160)}px`;
        pinMenu.style.top = `${Math.min(e.clientY, window.innerHeight - 50)}px`;
      });
    }
    document.addEventListener('mousedown', (e) => {
      if (!pinMenu.hidden && !pinMenu.contains(e.target as Node)) hidePinMenu();
    });
    pinMenu.addEventListener('click', async () => {
      const at = pinAt;
      hidePinMenu();
      const doc = ctx.currentDoc();
      if (!at || !doc) return;
      const note = await openNoteEditor({ quote: `p.${at.page.index} 이 위치에 붙이는 메모`, initial: '' });
      if (note === null || !note.trim()) return;
      const rect = { x: Math.max(0, at.x - 0.01), y: Math.max(0, at.y - 0.012), w: 0.02, h: 0.024 };
      const base = { docId: doc.id, page: at.page.index, kind: 'note' as const, color: NO_FILL, text: '', note: note.trim(), rects: [rect] };
      // 번역본이 있으면 반대쪽 같은 자리에도 (쪽 배치가 같으므로)
      const linkId = links.length && ctx.currentDoc()?.id === doc.id ? crypto.randomUUID() : null;
      const made = [await api.addAnnotation({ ...base, side: at.side, linkId })];
      if (linkId) made.push(await api.addAnnotation({ ...base, side: other(at.side), linkId }));
      pushUndo(createdStep('붙임 메모 추가', made));
      bus.emit('annotations:changed', { docId: doc.id });
    });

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
        if (hit) {
          focusCard(cardFor(hit).id);
          bus.emit('highlight:clicked', { annotation: hit });
        }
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
          const ko = a.ko || (pair && sideOf(pair) === 'ko' ? pair.text : '');
          return `
        <article class="card" data-id="${a.id}" style="--c:${a.color === NO_FILL ? '#b0b6c0' : a.color}">
          <header><span class="page-tag">p.${a.page}</span>${a.color !== NO_FILL && colorLabel(a.color) ? `<span class="color-tag" style="--c:${a.color}">${escapeHtml(colorLabel(a.color))}</span>` : ''}${a.kind === 'note' ? '<span class="kind-tag">메모</span>' : ''}${tag}
            <span class="spacer"></span>
            ${COLORS.map((c) => `<button class="mini-swatch" data-act="color" data-color="${c.value}" style="background:${c.value}" title="${escapeHtml(colorLabel(c.value, c.label))}(으)로 바꾸기"></button>`).join('')}
            <button class="icon" data-act="edit" title="메모 편집">✎</button>
            <button class="icon" data-act="delete" title="삭제">🗑</button>
          </header>
          ${isPin(a) ? '<p class="pin-label">📝 쪽 위치에 붙인 메모</p>' : `<blockquote>${escapeHtml(a.text)}</blockquote>`}
          ${ko ? `<blockquote class="ko-quote">${escapeHtml(ko)}</blockquote>` : ''}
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
      /** 고치기 전 값으로 되돌리는 단계 (연결된 짝은 main이 함께 바꾼다) */
      const patchStep = (label: string, next: AnnotationPatch): UndoStep => {
        const prev: AnnotationPatch = { color: a.color, note: a.note, kind: a.kind };
        return { label, undo: () => api.updateAnnotation(a.id, prev).then(() => undefined), redo: () => api.updateAnnotation(a.id, next).then(() => undefined) };
      };
      if (act === 'delete') {
        // 확인 창 없이 지우고, Ctrl+Z로 되살릴 수 있게 한다
        const group = a.linkId ? items.filter((x) => x.linkId === a.linkId) : [a];
        await api.deleteAnnotation(a.id);
        const st = createdStep(a.kind === 'note' ? '메모 삭제' : '하이라이트 삭제', group);
        pushUndo({ label: st.label, undo: st.redo, redo: st.undo });
        toast('삭제했습니다 (Ctrl+Z로 되돌리기)');
      } else if (act === 'color') {
        const next = { color: target.dataset.color! };
        pushUndo(patchStep('색 변경', next));
        await api.updateAnnotation(a.id, next);
      } else if (act === 'edit') {
        const note = await openNoteEditor({ quote: a.text, initial: a.note });
        if (note === null) return;
        const next: AnnotationPatch = { note: note.trim(), kind: note.trim() ? 'note' : 'highlight' };
        pushUndo(patchStep('메모 편집', next));
        await api.updateAnnotation(a.id, next);
      } else {
        bus.emit('nav:record', undefined); // 뒤로 가기용: 메모로 뛰기 전 자리
        const v = viewers[sideOf(a)];
        if (v.pdf && document.body.dataset.split !== (sideOf(a) === 'orig' ? 'ko' : 'orig')) v.scrollTo(a.page, a.rects[0]?.y ?? 0);
        else viewers.orig.scrollTo(a.page, a.rects[0]?.y ?? 0);
        return;
      }
      bus.emit('annotations:changed', { docId: a.docId });
    });

    const reload = async () => {
      const doc = ctx.currentDoc();
      const list = doc ? await api.listAnnotations(doc.id) : [];
      if (ctx.currentDoc()?.id !== doc?.id) return; // 그사이 다른 문서로 바꿈
      items = list;
      renderList();
      redraw();
    };

    bus.on('document:opened', () => {
      links = [];
      undoStack.length = 0;
      redoStack.length = 0;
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
