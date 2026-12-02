// 하이라이트 번역 (화면): 하이라이트하면 옆에 번역 말풍선을 띄운다. 칠하기는 번역을 기다리지 않는다.
// - annotations 모듈이 만든 하이라이트·누른 하이라이트·[번역] 버튼을 bus로 받는다.
// - 결과는 main이 그 하이라이트에 붙인다. 여기서는 요청한 문서를 지금 보고 있을 때만 말풍선을 고친다.
// - 한국어 문서에서는 하지 않는다 (문서 언어는 저장된 것을 쓰고, 아직 모르면 여기서 판별해 저장한다).
// - 글을 고르기만 해도(칠하기 전) 선택 메뉴 바로 아래에 번역을 보여 준다 (설정 `dragTranslate`). 사용량을 아끼려고
//   저장된 번역부터 찾고, 한 문단(DRAG_TRANSLATE_MAX)이 넘으면 눌러야 번역하고, 고른 뒤 잠깐(SETTLE_MS) 그대로일 때만 Claude를 부르며,
//   Claude는 한 번에 하나만 기다린다(그사이 여러 번 다시 고르면 마지막 것만 이어서). 받은 번역은 저장되어, 그 글을 칠하면 다시 부르지 않는다.
import { AUTO_TRANSLATE_MAX, DRAG_TRANSLATE_MAX, type Annotation, type SnippetPart } from '../../shared/types';
import { detectLanguage } from '../../shared/language';
import { openPdfCopy, reasonOf } from '../pdf-copy';
import { fullText, pageText } from '../pdftext';
import { readSelectionParts } from '../selection-read';
import { el } from '../ui';
import { isPin, NO_FILL } from './annotations';
import type { RendererContext, RendererModule } from './types';

/** 앞뒤 문맥으로 보내는 글자 수 */
const CONTEXT = 600;
/** 글을 고른 뒤 이만큼 그대로 두면 Claude에게 보낸다 (고른 범위를 고치는 동안에는 부르지 않게) */
const SETTLE_MS = 400;

/** 번역할 만한 글인지: 글자가 3개 이상이고 한글이 아닌 글 */
const isForeignText = (text: string) => {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  return letters >= 3 && (text.match(/[가-힣]/g)?.length ?? 0) / letters < 0.3;
};

/** 쪽의 글에서 고른 부분의 앞뒤. 띄어쓰기·하이픈 차이는 무시하고 찾고, 못 찾으면 null */
function around(page: string, text: string): { before: string; after: string } | null {
  const strip = /[\s-]/;
  const at: number[] = [];
  let flat = '';
  for (let i = 0; i < page.length; i++) {
    if (strip.test(page[i])) continue;
    at.push(i);
    flat += page[i];
  }
  const want = text.replace(/[\s-]/g, '');
  const k = want ? flat.indexOf(want) : -1;
  return k < 0 ? null : { before: page.slice(0, at[k]), after: page.slice(at[k + want.length - 1] + 1) };
}

/** 말풍선의 한 부분: 하이라이트(saved) 또는 [번역]으로 고른 글. 여러 쪽에 걸치면 쪽마다 하나 */
interface Part extends SnippetPart {
  id: string;
  docId: string;
  saved: boolean;
  ko: string;
}
/** pending: 번역 중, error: 실패, ask: 아직 없음(눌러야 번역) */
type State = { status: 'pending' } | { status: 'error'; why: string } | { status: 'ask'; why: string };

export const highlightKoModule: RendererModule = {
  id: 'highlight-ko',
  setup(ctx: RendererContext) {
    const { api, bus, viewer } = ctx;
    const isCurrent = (docId: string) => ctx.currentDoc()?.id === docId;
    let auto = true;
    let dragAuto = true;
    void api.getSettings().then((s) => {
      auto = s.highlightTranslate;
      dragAuto = s.dragTranslate;
    });
    window.addEventListener('app:settings-changed', (e) => {
      const s = (e as CustomEvent<{ highlightTranslate: boolean; dragTranslate: boolean }>).detail;
      auto = s.highlightTranslate;
      dragAuto = s.dragTranslate;
      if (!dragAuto) hideSel();
    });

    // ---- 문서 언어 ----
    const languages = new Map<string, Promise<boolean>>();
    const canTranslate = (docId: string): Promise<boolean> => {
      let p = languages.get(docId);
      if (!p) {
        p = (async () => {
          let lang = await api.documentLanguage(docId);
          if (!lang) {
            const pdf = await openPdfCopy(api, docId);
            try {
              lang = detectLanguage((await fullText(pdf)).text);
            } finally {
              void pdf.destroy();
            }
            await api.saveLanguage(docId, lang);
          }
          return lang !== 'ko';
        })();
        languages.set(docId, p);
        // 판별하지 못했으면 다음에 다시 해 본다
        p.catch((err) => {
          console.warn('[highlight-ko] 언어를 알 수 없음', docId, err);
          languages.delete(docId);
        });
      }
      return p.catch(() => false);
    };

    // ---- 번역 ----
    const states = new Map<string, State>();
    /** 이번에 켠 동안 번역을 부탁한 글 (실행 취소했다가 다시 실행하면 그 결과를 다시 붙인다) */
    const wanted = new Set<string>();
    const textKey = (p: { docId: string; page: number; text: string }) => `${p.docId}|${p.page}|${p.text}`;

    const contextOf = async (p: Part): Promise<{ before: string; after: string }> => {
      const pdf = viewer.pdf;
      const none = { before: '', after: '' };
      if (!pdf || !isCurrent(p.docId)) return none;
      try {
        const found = around(await pageText(pdf, p.page), p.text);
        if (!found) return none;
        let { before, after } = found;
        if (before.length < CONTEXT && p.page > 1) before = `${await pageText(pdf, p.page - 1)}\n${before}`;
        if (after.length < CONTEXT && p.page < pdf.numPages) after = `${after}\n${await pageText(pdf, p.page + 1)}`;
        return { before: before.slice(-CONTEXT), after: after.slice(0, CONTEXT) };
      } catch {
        return none; // 그사이 문서를 닫음. 문맥 없이 번역한다
      }
    };

    /** allowClaude가 아니면 저장된 번역(과 이미 하고 있는 번역)만 쓴다 */
    const translate = async (p: Part, allowClaude: boolean, why = '', purpose?: 'drag') => {
      if (states.get(p.id)?.status === 'pending') return;
      states.set(p.id, { status: 'pending' });
      if (allowClaude) wanted.add(textKey(p));
      render();
      try {
        const around = await contextOf(p);
        const r = await api.translateSnippet({ docId: p.docId, page: p.page, text: p.text, rects: p.rects, ...around, annotationId: p.saved ? p.id : undefined, allowClaude, purpose });
        if (r) {
          p.ko = r.ko;
          pop?.parts.filter((x) => x.id === p.id).forEach((x) => (x.ko = r.ko));
          states.delete(p.id);
          if (p.saved) bus.emit('annotations:changed', { docId: p.docId });
        } else if (why) states.set(p.id, { status: 'ask', why });
        else states.delete(p.id);
      } catch (err) {
        console.warn('[highlight-ko] 번역 실패', p.docId, err);
        wanted.delete(textKey(p));
        states.set(p.id, { status: 'error', why: reasonOf(err) });
      }
      render();
    };

    // ---- 말풍선 ----
    let pop: { docId: string; parts: Part[]; el: HTMLElement } | null = null;
    const close = () => {
      pop?.el.remove();
      pop = null;
    };
    const show = (docId: string, parts: Part[]) => {
      close();
      const last = parts[parts.length - 1];
      const page = last && isCurrent(docId) ? viewer.pages[last.page - 1] : undefined;
      if (!page) return;
      const box = el('div', { class: 'hl-ko-pop', role: 'status' });
      // 말풍선 안을 누르거나 글자를 고를 때 본문의 선택·하이라이트 동작이 일어나지 않게
      for (const t of ['mousedown', 'mouseup', 'click'] as const) box.addEventListener(t, (e) => e.stopPropagation());
      box.addEventListener('click', (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'close') close();
        else if (act === 'go') for (const p of parts) if (!p.ko && states.get(p.id)?.status !== 'pending') void translate(p, true);
      });
      page.div.appendChild(box);
      pop = { docId, parts, el: box };
      render();
    };
    /** 부분마다 번역·상태를 적고, 누를 것이 있으면 [data-act=go] 버튼. waiting: 아직 상태가 없는 부분도 "번역 중…"으로 */
    const fill = (box: HTMLElement, parts: Part[], waiting = false) => {
      let button = '';
      for (const p of parts) {
        const s = states.get(p.id);
        if (p.ko) box.appendChild(el('p', { class: 'hl-ko-text' }, p.ko));
        else if (s?.status === 'pending' || (!s && waiting)) box.appendChild(el('p', { class: 'hl-ko-wait' }, '번역 중…'));
        else if (s?.status === 'error') {
          box.appendChild(el('p', { class: 'hl-ko-err' }, `번역하지 못했어요: ${s.why}`));
          button = '다시';
        } else {
          box.appendChild(el('p', { class: 'hl-ko-wait' }, s?.why || '아직 번역하지 않았어요.'));
          button ||= '번역하기';
        }
      }
      if (button) box.appendChild(el('button', { type: 'button', class: 'primary', 'data-act': 'go' }, button));
    };
    const render = () => {
      renderSel();
      if (!pop) return;
      const { parts, el: box } = pop;
      box.replaceChildren();
      const head = el('div', { class: 'hl-ko-head' }, '번역');
      head.appendChild(el('button', { type: 'button', class: 'hl-ko-x', 'data-act': 'close', title: '닫기 (Esc)', 'aria-label': '닫기' }, '×'));
      box.appendChild(head);
      fill(box, parts);
      // 하이라이트 바로 아래. 화면 아래로 넘치면 위에 둔다
      const { rects } = parts[parts.length - 1];
      const bottom = Math.max(...rects.map((r) => r.y + r.h));
      const top = Math.min(...rects.map((r) => r.y));
      box.style.left = `${Math.min(Math.max(Math.min(...rects.map((r) => r.x)), 0.02), 0.45) * 100}%`;
      box.style.bottom = 'auto';
      box.style.top = `calc(${bottom * 100}% + 6px)`;
      const view = viewer.container.getBoundingClientRect();
      const page = box.parentElement!.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      if (b.bottom > view.bottom && page.top + top * page.height - b.height - 6 > view.top) {
        box.style.top = 'auto';
        box.style.bottom = `calc(${(1 - top) * 100}% + 6px)`;
      }
    };
    // ---- 고르기만 했을 때: 선택 메뉴 바로 아래의 번역 ----
    // 선택 메뉴(annotations 모듈)의 자리·크기·숨김을 지켜보고 따라간다. 메뉴는 고칠 때마다 data-side를 다시 적으므로
    // 새로 고를 때마다 알 수 있다. 같은 글이면 자리만 옮긴다(스크롤을 따라가는 경우 등).
    const toolbar = document.getElementById('selection-toolbar')!;
    const selBox = el('div', { class: 'sel-ko', role: 'status' });
    selBox.hidden = true;
    document.body.appendChild(selBox);
    interface Sel {
      docId: string;
      key: string;
      parts: Part[];
      waiting: boolean;
    }
    let sel: Sel | null = null;
    let selSeq = 0;
    const hideSel = () => {
      sel = null;
      selBox.hidden = true;
      selBox.replaceChildren();
    };
    /** 메뉴 바로 아래. 메뉴가 고른 글 위에 있으면 메뉴 위로 (고른 글을 가리지 않게), 아래에 자리가 없으면 고른 글 위로 */
    const placeSel = () => {
      if (!sel) return;
      const t = toolbar.getBoundingClientRect();
      const s = window.getSelection();
      const picked = s && s.rangeCount && !s.isCollapsed ? s.getRangeAt(0).getBoundingClientRect() : null;
      const gap = 4;
      const margin = 8;
      selBox.style.left = `${t.left}px`;
      selBox.style.width = `${t.width}px`;
      const below = window.innerHeight - t.bottom - gap - margin;
      const toolbarAbove = !!picked && t.bottom <= picked.top + 2;
      let up: number | null = null; // 아래 끝을 이 높이에 맞춘다 (위로 자람)
      if (toolbarAbove) up = t.top - gap;
      else if (below < 80) up = (picked ? Math.min(picked.top, t.top) : t.top) - gap;
      if (up === null) {
        selBox.style.top = `${t.bottom + gap}px`;
        selBox.style.bottom = 'auto';
        selBox.style.maxHeight = `${below}px`;
      } else {
        selBox.style.top = 'auto';
        selBox.style.bottom = `${window.innerHeight - up}px`;
        selBox.style.maxHeight = `${Math.max(60, up - margin)}px`;
      }
    };
    function renderSel() {
      if (!sel) return;
      selBox.replaceChildren();
      fill(selBox, sel.parts, sel.waiting);
      selBox.hidden = false;
      placeSel();
    }
    // Claude는 한 번에 하나만. 기다리는 동안 다시 고르면 마지막 것만 남긴다 (지나간 선택은 부르지 않음)
    let dragBusy = false;
    let dragNext: Sel | null = null;
    const askDrag = async (s: Sel) => {
      if (dragBusy) {
        dragNext = s;
        return;
      }
      dragBusy = true;
      try {
        await Promise.all(s.parts.filter((p) => !p.ko).map((p) => translate(p, true, '', 'drag')));
      } finally {
        dragBusy = false;
        const next = dragNext;
        dragNext = null;
        if (next && next === sel) void askDrag(next);
      }
    };
    const startSel = async (docId: string, key: string, list: SnippetPart[]) => {
      hideSel();
      const seq = ++selSeq;
      const parts: Part[] = list.filter((p) => isForeignText(p.text)).map((p) => ({ ...p, id: crypto.randomUUID(), docId, saved: false, ko: '' }));
      if (!parts.length || !(await canTranslate(docId)) || seq !== selSeq || toolbar.hidden || !isCurrent(docId)) return;
      const s: Sel = { docId, key, parts, waiting: true };
      sel = s;
      renderSel();
      // 저장된 번역부터 (전체 번역의 문장, 전에 옮긴 같은 글: Claude를 부르지 않음)
      await Promise.all(parts.map((p) => translate(p, false)));
      if (sel !== s) return;
      const left = parts.filter((p) => !p.ko && states.get(p.id)?.status !== 'error');
      const length = left.reduce((n, p) => n + p.text.length, 0);
      if (length > DRAG_TRANSLATE_MAX) {
        s.waiting = false;
        for (const p of left) states.set(p.id, { status: 'ask', why: `글이 길어서(${length.toLocaleString('ko-KR')}자) 바로 번역하지 않았어요. Claude 사용량이 들어요.` });
        return render();
      }
      if (!left.length) {
        s.waiting = false;
        return render();
      }
      await new Promise((ok) => setTimeout(ok, SETTLE_MS));
      if (sel === s) void askDrag(s);
    };
    const onToolbar = () => {
      const doc = ctx.currentDoc();
      if (toolbar.hidden || toolbar.dataset.side !== 'orig' || !dragAuto || !doc) {
        if (sel) hideSel();
        return;
      }
      const parts = readSelectionParts(viewer.pages);
      if (!parts.length) return hideSel();
      const key = `${doc.id}|${JSON.stringify(parts.map((p) => [p.page, p.text]))}`;
      if (sel?.key === key) return placeSel();
      void startSel(doc.id, key, parts);
    };
    new MutationObserver(onToolbar).observe(toolbar, { attributes: true, attributeFilter: ['hidden', 'style', 'data-side'], childList: true });
    window.addEventListener('resize', placeSel);
    // 누를 때 본문의 선택이 풀리지 않게 (메뉴와 같이)
    selBox.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    selBox.addEventListener('click', (e) => {
      if (!sel || (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act !== 'go') return;
      sel.waiting = false;
      for (const p of sel.parts) if (!p.ko && states.get(p.id)?.status !== 'pending') void translate(p, true, '', 'drag');
    });

    viewer.container.addEventListener('mousedown', () => {
      close();
      // 새로 고르기 시작함: 지난 번역 칸은 바로 치운다 (다 고르면 메뉴와 함께 다시 뜬다)
      ++selSeq;
      hideSel();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
    });

    const toPart = (a: Annotation): Part => ({ id: a.id, docId: a.docId, page: a.page, text: a.text, rects: a.rects, saved: true, ko: a.ko ?? '' });
    const isHighlight = (a: Annotation) => a.side !== 'ko' && a.color !== NO_FILL && !isPin(a);

    // 하이라이트를 만들었을 때
    bus.on('highlight:made', async ({ docId, annotations }) => {
      const parts = annotations.filter((a) => isHighlight(a) && isForeignText(a.text)).map(toPart);
      if (!auto || !parts.length || !(await canTranslate(docId))) return;
      const length = parts.reduce((n, p) => n + p.text.length, 0);
      const long = length > AUTO_TRANSLATE_MAX;
      // 그사이 다른 문서를 열었으면 말풍선은 띄우지 않고 번역만 한다 (그 하이라이트에 붙는다)
      if (isCurrent(docId)) show(docId, parts);
      for (const p of parts) void translate(p, !long, `글이 길어서(${length.toLocaleString('ko-KR')}자) 자동으로 번역하지 않았어요. Claude 사용량이 들어요.`);
    });
    // 실행 취소했다가 다시 만들었을 때: 전에 부탁한 번역만 다시 붙인다 (새로 부르지 않음)
    bus.on('highlight:restored', ({ annotations }) => {
      for (const p of annotations.filter(isHighlight).map(toPart)) if (!p.ko && wanted.has(textKey(p))) void translate(p, false);
    });
    // 하이라이트를 눌렀을 때
    bus.on('highlight:clicked', async ({ annotation: a }) => {
      if (a.side === 'ko' || isPin(a) || (!a.ko && (!isHighlight(a) || !isForeignText(a.text) || !(await canTranslate(a.docId))))) return;
      show(a.docId, [toPart(a)]);
    });
    // 선택 메뉴의 [번역]
    bus.on('selection:translate', ({ docId, parts: list }) => {
      const parts: Part[] = list.map((p) => ({ ...p, id: crypto.randomUUID(), docId, saved: false, ko: '' }));
      const length = parts.reduce((n, p) => n + p.text.length, 0);
      const long = length > AUTO_TRANSLATE_MAX;
      show(docId, parts);
      for (const p of parts) void translate(p, !long, `글이 길어요(${length.toLocaleString('ko-KR')}자). Claude 사용량이 들어요.`);
    });

    // 말풍선의 하이라이트를 지우거나 실행 취소하면 말풍선도 닫는다
    bus.on('annotations:changed', async ({ docId }) => {
      const shown = pop;
      if (!shown || shown.docId !== docId || !shown.parts.some((p) => p.saved)) return;
      const ids = new Set((await api.listAnnotations(docId)).map((a) => a.id));
      if (pop === shown && !shown.parts.some((p) => ids.has(p.id))) close();
    });
    // 선택 메뉴의 [번역]은 번역할 수 있는 문서에서만 보인다 (모양은 styles.css)
    bus.on('document:opened', async ({ doc }) => {
      close();
      hideSel();
      delete document.body.dataset.canTranslate;
      if ((await canTranslate(doc.id)) && isCurrent(doc.id)) document.body.dataset.canTranslate = '1';
    });
    bus.on('document:closed', () => {
      close();
      hideSel();
      delete document.body.dataset.canTranslate;
    });
  },
};
