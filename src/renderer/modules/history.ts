// 이동 기록 (뒤로·앞으로): 브라우저처럼 "뛰어서 이동"하기 전 자리를 기록하고 [←]/[→]로 돌아간다.
// - 뛰어서 이동하는 곳(라이브러리 ↔ 문서, 근거·출처 쪽, 메모 위치, 쪽 번호 이동, 여러 논문 질문 표 ↔ 논문, 메모 모음 ↔ 메모)은
//   이동 전에 bus 'nav:record'를 보낸다. 일반 스크롤은 기록하지 않는다.
// - 기록하는 자리: 화면(라이브러리·문서), 문서와 쪽·쪽 안 위치(원문·번역본 둘 다), 열려 있던 패널(질문 표·메모 모음)과 그 스크롤·칸
// - 도구줄 [←][→] (갈 곳이 없으면 흐리게), Alt+←/→, 마우스 뒤로·앞으로 버튼
import type { RendererContext, RendererModule } from './types';
import type { PdfViewer } from './viewer';

type ViewPos = { page: number; y: number };
type Place =
  | { kind: 'home' }
  | { kind: 'reader'; docId: string; path: string; orig: ViewPos; ko: ViewPos | null }
  | { kind: 'compare'; sessionId: string; scrollTop: number; scrollLeft: number; cell: string; underReader: boolean }
  | { kind: 'collection'; scope: string; scrollTop: number; underReader: boolean; reader: Place | null };

const MAX = 50;

/** 보기의 지금 자리: 쪽과 그 쪽 안의 위치(0~1). 확대 배율이 바뀌어도 같은 곳으로 돌아오게 비율로 */
function posOf(v: PdfViewer): ViewPos | null {
  if (!v.pdf || !v.pages.length) return null;
  const page = v.currentPage();
  const div = v.pages[page - 1]?.div;
  if (!div) return { page, y: 0 };
  const y = (v.container.scrollTop - div.offsetTop) / Math.max(1, div.offsetHeight);
  return { page, y: Math.max(0, Math.min(1, Math.round(y * 1000) / 1000)) };
}

export const historyModule: RendererModule = {
  id: 'history',
  setup(ctx: RendererContext) {
    const { bus, viewer, koViewer } = ctx;
    const back: Place[] = [];
    const forward: Place[] = [];
    let restoring = false;
    const backBtn = document.querySelector<HTMLButtonElement>('[data-nav=back]')!;
    const fwdBtn = document.querySelector<HTMLButtonElement>('[data-nav=forward]')!;
    const compareEl = document.getElementById('compare')!;
    const collectionEl = document.getElementById('collection')!;

    const readerPlace = (): Place | null => {
      const doc = ctx.currentDoc();
      const orig = posOf(viewer);
      if (!doc || !orig || document.body.dataset.view !== 'reader') return null;
      return { kind: 'reader', docId: doc.id, path: doc.path, orig, ko: posOf(koViewer) };
    };

    const capture = (): Place => {
      const underReader = document.body.dataset.view === 'reader';
      if (!compareEl.hidden)
        return {
          kind: 'compare',
          sessionId: compareEl.dataset.session ?? '',
          scrollTop: compareEl.querySelector('.cmp-table-wrap')?.scrollTop ?? 0,
          scrollLeft: compareEl.querySelector('.cmp-table-wrap')?.scrollLeft ?? 0,
          cell: compareEl.dataset.cell ?? '',
          underReader,
        };
      if (!collectionEl.hidden)
        return {
          kind: 'collection',
          scope: collectionEl.querySelector<HTMLSelectElement>('[name=scope]')?.value ?? 'all',
          scrollTop: collectionEl.querySelector('.collection-list')?.scrollTop ?? 0,
          underReader,
          reader: underReader ? readerPlace() : null,
        };
      return readerPlace() ?? { kind: 'home' };
    };

    const same = (a: Place | undefined, b: Place) => !!a && JSON.stringify(a) === JSON.stringify(b);
    const update = () => {
      backBtn.disabled = !back.length;
      fwdBtn.disabled = !forward.length;
    };

    /** 이동하기 전 자리 기록 (되돌아가는 중에는 기록하지 않음) */
    bus.on('nav:record', () => {
      if (restoring) return;
      const p = capture();
      if (same(back[back.length - 1], p)) return;
      back.push(p);
      if (back.length > MAX) back.shift();
      forward.length = 0;
      update();
    });

    const restoreReader = async (p: Extract<Place, { kind: 'reader' }>) => {
      if (ctx.currentDoc()?.id !== p.docId || document.body.dataset.view !== 'reader') await ctx.openPath(p.path);
      viewer.scrollTo(p.orig.page, p.orig.y, false);
      // 나란히 보기(원문·번역)면 번역본도 함께
      if (p.ko && koViewer.pdf) setTimeout(() => koViewer.scrollTo(p.ko!.page, p.ko!.y, false), 60);
    };

    const restore = async (p: Place) => {
      if (p.kind !== 'compare') compareEl.hidden = true;
      if (p.kind !== 'collection') collectionEl.hidden = true;
      if (p.kind === 'home') {
        if (document.body.dataset.view === 'reader') await ctx.goHome();
      } else if (p.kind === 'reader') {
        await restoreReader(p);
      } else if (p.kind === 'compare') {
        if (!p.underReader && document.body.dataset.view === 'reader') await ctx.goHome();
        bus.emit('compare:open', { sessionId: p.sessionId, scrollTop: p.scrollTop, scrollLeft: p.scrollLeft, cell: p.cell });
      } else {
        if (p.reader?.kind === 'reader') await restoreReader(p.reader);
        else if (!p.underReader && document.body.dataset.view === 'reader') await ctx.goHome();
        bus.emit('collection:open', { scope: p.scope, scrollTop: p.scrollTop });
      }
    };

    const go = async (from: Place[], to: Place[]) => {
      const p = from.pop();
      if (!p) return;
      to.push(capture());
      update();
      restoring = true;
      try {
        await restore(p);
      } catch (err) {
        console.warn('[history] 되돌아가지 못함', err);
      } finally {
        // 되돌아가며 생긴 열기·이동(openPath·goHome이 보내는 기록)은 restore 안에서 곧바로 일어나므로 여기서 푼다.
        // (시간을 두고 풀면 그 사이에 사용자가 한 이동이 기록되지 않았다)
        restoring = false;
        bus.emit('nav:restored', undefined);
      }
    };
    const goBack = () => void go(back, forward);
    const goForward = () => void go(forward, back);

    backBtn.addEventListener('click', goBack);
    fwdBtn.addEventListener('click', goForward);
    window.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.shiftKey) return;
      if (e.key === 'ArrowLeft') (e.preventDefault(), goBack());
      else if (e.key === 'ArrowRight') (e.preventDefault(), goForward());
    });
    // 마우스 옆 버튼 (뒤로 3, 앞으로 4)
    window.addEventListener('mouseup', (e) => {
      if (e.button === 3) (e.preventDefault(), goBack());
      else if (e.button === 4) (e.preventDefault(), goForward());
    });
    update();
  },
};
