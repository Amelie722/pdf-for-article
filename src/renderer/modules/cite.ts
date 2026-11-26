// 근거 표시: Claude 답변의 근거 원문을 본문에서 찾아 임시 하이라이트하고, 옆에 원문·번역 팝업을 띄운다.
// 임시 하이라이트는 저장하지 않는다. [하이라이트로 저장]·[메모로 저장]을 눌러야 주석으로 남는다.
import type { SentenceLink } from '../../shared/translation';
import type { Annotation, NormRect } from '../../shared/types';
import { el } from '../ui';
import { COLORS, mergeRects } from './annotations';
import type { RendererContext, RendererModule } from './types';
import type { PageView } from './viewer';

const LIGATURES: Record<string, string> = { 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
/** 비교용 정규화: 소문자, 리가처 풀기, 따옴표 통일. 공백·하이픈·대시는 빼서 줄바꿈·하이픈 끊김을 무시한다. */
function normChar(c: string): string {
  if (LIGATURES[c]) return LIGATURES[c];
  if (/[\s­\-‐‑‒–—]/.test(c)) return '';
  if (/[‘’‛′]/.test(c)) return "'";
  if (/[“”„″]/.test(c)) return '"';
  return c.toLowerCase();
}
const normalize = (s: string) => Array.from(s).map(normChar).join('');

/** 텍스트 레이어에서 quote 위치를 찾아 페이지 대비 비율 사각형으로 */
function locate(page: PageView, quote: string): NormRect[] | null {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(page.textLayer, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  let hay = '';
  const map: Array<{ node: Text; off: number }> = [];
  for (const node of nodes) {
    const t = node.data;
    for (let i = 0; i < t.length; i++) {
      const out = normChar(t[i]);
      for (const ch of out) {
        hay += ch;
        map.push({ node, off: i });
      }
    }
  }
  const q = normalize(quote);
  if (q.length < 6 || !hay) return null;
  let start = hay.indexOf(q);
  let end = start >= 0 ? start + q.length - 1 : -1;
  if (start < 0 && q.length > 50) {
    // 앞뒤 40자로 다시 찾기 (가운데에 줄바꿈·각주 등이 끼어 있어도)
    const head = q.slice(0, 40);
    const tail = q.slice(-40);
    const a = hay.indexOf(head);
    const b = a >= 0 ? hay.indexOf(tail, a) : -1;
    if (a >= 0 && b >= 0 && b - a < q.length * 2) [start, end] = [a, b + tail.length - 1];
    else if (a >= 0) [start, end] = [a, a + head.length - 1];
  }
  if (start < 0) return null;
  const range = document.createRange();
  range.setStart(map[start].node, map[start].off);
  range.setEnd(map[end].node, map[end].off + 1);
  const box = page.div.getBoundingClientRect();
  const rects = Array.from(range.getClientRects())
    .filter((r) => r.width > 1 && r.height > 1)
    .map((r) => ({ x: (r.left - box.left) / box.width, y: (r.top - box.top) / box.height, w: r.width / box.width, h: r.height / box.height }));
  return rects.length ? mergeRects(rects) : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 그 쪽의 글자 층이 그려질 때까지 기다린다 (최대 약 4초) */
async function waitForText(page: PageView): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    if (page.textLayer.textContent?.trim()) return true;
    await sleep(100);
  }
  return false;
}

export const citeModule: RendererModule = {
  id: 'cite',
  setup(ctx: RendererContext) {
    const { api, bus, viewer, koViewer } = ctx;
    let cleanup: (() => void) | null = null;
    /** 번역본이 열려 있으면 문장 위치 (원문 근거 → 번역본 같은 문장) */
    let links: SentenceLink[] = [];
    bus.on('translation:loaded', ({ docId, links: l }) => {
      if (ctx.currentDoc()?.id === docId) links = l;
    });
    bus.on('translation:cleared', () => (links = []));
    const overlaps = (a: NormRect, b: NormRect) => {
      const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      return w > 0.002 && h > Math.min(a.h, b.h) * 0.4;
    };
    /** 원문에서 찾은 근거와 겹치는 문장들의 번역본 위치·번역문 */
    const koOf = (page: number, rects: NormRect[]) => {
      const hit = links.filter((l) => l.page === page && l.orig.some((a) => rects.some((b) => overlaps(a, b))));
      const r = hit.flatMap((l) => l.ko);
      return r.length ? { rects: mergeRects(r), text: hit.map((l) => l.koText).join(' ') } : null;
    };
    const clear = () => {
      cleanup?.();
      cleanup = null;
    };

    bus.on('cite:show', async (c) => {
      clear();
      const doc = ctx.currentDoc();
      const target = viewer.pages[c.page - 1];
      if (!doc || !target) return;
      viewer.scrollTo(c.page);
      await waitForText(target);
      // 쪽 번호가 조금 틀렸을 수 있으니 앞뒤 1쪽도 찾아본다
      let found: { page: PageView; rects: NormRect[] } | null = null;
      for (const p of [target, viewer.pages[c.page - 2], viewer.pages[c.page]]) {
        if (!p) continue;
        if (p !== target) await waitForText(p);
        const rects = locate(p, c.quote);
        if (rects) {
          found = { page: p, rects };
          break;
        }
      }
      if (ctx.currentDoc()?.id !== doc.id) return;
      const page = found?.page ?? target;
      if (found) viewer.scrollTo(page.index, Math.max(0, found.rects[0].y - 0.15));

      // 임시 하이라이트 (원문 + 번역본이 열려 있으면 번역본의 같은 문장도)
      const mark = (pg: PageView, r: NormRect) => {
        const d = el('div', { class: 'hl hl-cite' });
        d.style.cssText = `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%`;
        pg.hlLayer.appendChild(d);
        return d;
      };
      const koPage = koViewer.pdf ? koViewer.pages[page.index - 1] : undefined;
      const ko = found && koPage ? koOf(page.index, found.rects) : null;
      const marks = [...(found?.rects ?? []).map((r) => mark(page, r)), ...(ko && koPage ? ko.rects.map((r) => mark(koPage, r)) : [])];
      // '번역만' 보기면 번역본 쪽으로 이동해 보여 준다
      const onlyKo = document.body.dataset.split === 'ko' && !!koPage;
      if (onlyKo && ko) koViewer.scrollTo(page.index, Math.max(0, ko.rects[0].y - 0.15));

      // 팝업
      const showKo = c.ko && c.lang !== 'ko';
      const pop = el('div', { class: 'cite-pop' });
      pop.appendChild(el('div', { class: 'cite-pop-head' }, `근거 [${c.id}] · p.${page.index}`));
      if (!found) pop.appendChild(el('p', { class: 'cite-miss' }, '본문에서 정확한 위치를 찾지 못했습니다. 이 쪽 근처를 확인해 주세요.'));
      pop.appendChild(el('p', { class: 'cite-orig' }, c.quote));
      if (showKo) pop.appendChild(el('p', { class: 'cite-ko' }, c.ko));
      const actions = el('div', { class: 'cite-actions' });
      const saveHl = el('button', {}, '하이라이트로 저장');
      const saveNote = el('button', {}, '메모로 저장');
      const close = el('button', { class: 'primary' }, '닫기');
      if (!found) saveHl.setAttribute('disabled', ''), saveNote.setAttribute('disabled', '');
      saveNote.title = showKo ? '번역을 메모로 남깁니다' : '근거임을 메모로 남깁니다';
      actions.append(saveHl, saveNote, close);
      pop.appendChild(actions);
      if (ko && !onlyKo) pop.appendChild(el('p', { class: 'cite-hint' }, '오른쪽 번역본에도 같은 부분을 표시했습니다.'));
      const anchorRects = onlyKo && ko ? ko.rects : found?.rects;
      const last = anchorRects?.[anchorRects.length - 1];
      pop.style.top = last ? `calc(${(last.y + last.h) * 100}% + 8px)` : '24px';
      pop.style.left = `${Math.min(Math.max(anchorRects?.[0].x ?? 0.08, 0.02), 0.45) * 100}%`;
      pop.addEventListener('mousedown', (e) => e.stopPropagation());
      pop.addEventListener('mouseup', (e) => e.stopPropagation());
      (onlyKo ? koPage! : page).div.appendChild(pop);

      const save = async (asNote: boolean) => {
        if (!found) return;
        const note = asNote ? (showKo ? `번역: ${c.ko}` : `Claude 답변 근거 [${c.id}]`) : '';
        const kind = asNote ? 'note' : 'highlight';
        const linkId = ko ? crypto.randomUUID() : null;
        const made: Annotation[] = [
          await api.addAnnotation({ docId: doc.id, page: page.index, kind, color: COLORS[0].value, text: c.quote, note, rects: found.rects, side: 'orig', linkId }),
        ];
        // 번역본이 있으면 같은 문장에도 함께 저장 (원문·번역 연결)
        if (ko) made.push(await api.addAnnotation({ docId: doc.id, page: page.index, kind, color: COLORS[0].value, text: ko.text, note, rects: ko.rects, side: 'ko', linkId }));
        bus.emit('annotations:created', { annotations: made, label: asNote ? '근거 메모 저장' : '근거 하이라이트 저장' });
        bus.emit('annotations:changed', { docId: doc.id });
        clear();
      };
      saveHl.addEventListener('click', () => void save(false));
      saveNote.addEventListener('click', () => void save(true));
      close.addEventListener('click', clear);
      cleanup = () => {
        marks.forEach((m) => m.remove());
        pop.remove();
      };
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') clear();
    });
    bus.on('document:opened', clear);
    bus.on('document:closed', clear);
  },
};
