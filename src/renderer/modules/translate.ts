// 3단계 번역 화면: [번역] → 본문 분석 → 용어집 확인·수정 → 쪽 단위 번역(진행률·취소·이어하기) → 원문·번역 나란히 보기.
import { fmtTokens, fmtUsd } from '../../shared/pricing';
import { holdText, type GlossaryEntry, type TranslationInfo, type TranslationStatus } from '../../shared/translation';
import type { DocumentRecord } from '../../shared/types';
import { reasonOf } from '../pdf-copy';
import { appConfirm, escapeHtml, showSheet, toast } from '../ui';
import { isCovered, type Cover } from '../textfind';
import type { RendererContext, RendererModule } from './types';

type Split = 'orig' | 'both' | 'ko';
const SPLIT_KEY = 'reader.split';

export const translateModule: RendererModule = {
  id: 'translate',
  setup(ctx: RendererContext) {
    const { api, bus, viewer, koViewer } = ctx;
    const btn = document.getElementById('btn-translate') as HTMLButtonElement;
    const toggle = document.querySelector<HTMLElement>('.split-toggle')!;
    const dlg = document.getElementById('translate-dialog') as HTMLDialogElement;
    const body = dlg.querySelector<HTMLElement>('.tr-body')!;
    const actions = dlg.querySelector<HTMLElement>('.tr-actions')!;
    // 번역 일은 논문을 바꿔도 계속되므로, 화면의 상태는 모두 문서 ID에 묶는다:
    // - 무엇을 할지는 main의 번역 줄이 정한다. 화면은 맡기고(queueTranslation) 상태를 보여 주기만 한다
    // - info: 지금 연 문서의 상태만 (다른 문서의 결과가 늦게 와도 넣지 않는다 → apply)
    // - dlgDoc: 번역 창이 어느 문서의 것인지. 창의 버튼은 "지금 연 문서"가 아니라 이 문서에 적용한다
    // - loadedFor: 번역본 보기에 불러온 문서
    let info: TranslationInfo | null = null;
    let dlgDoc: string | null = null;
    let loadedFor: string | null = null;
    const isCurrent = (docId: string) => ctx.currentDoc()?.id === docId;
    let provider: 'cli' | 'api' = 'cli';

    // ---- 보기 전환 ----
    const setSplit = (s: Split) => {
      const doc = ctx.currentDoc();
      const mine = !!koViewer.pdf && !!doc && loadedFor === doc.id;
      if (!mine) s = 'orig';
      document.body.dataset.split = s;
      toggle.querySelectorAll<HTMLElement>('[data-split]').forEach((b) => b.classList.toggle('active', b.dataset.split === s));
      if (mine) localStorage.setItem(`${SPLIT_KEY}.${doc.id}`, s);
      // 폭이 바뀌었으니 다시 맞춘다
      requestAnimationFrame(() => {
        if (s === 'both') return fitBoth();
        if (s === 'ko') koViewer.fitWidth();
        else viewer.fitWidth();
        if (koViewer.pdf) koViewer.setScale(s === 'ko' ? koViewer.scale : viewer.scale);
        if (s === 'ko') viewer.setScale(koViewer.scale);
      });
    };
    toggle.addEventListener('click', (e) => {
      const s = (e.target as HTMLElement).closest<HTMLElement>('[data-split]')?.dataset.split as Split | undefined;
      if (s) setSplit(s);
    });

    // ---- 원문·번역 경계 끌어서 너비 조절 ----
    const handle = document.getElementById('split-handle')!;
    const RATIO_KEY = 'reader.splitRatio';
    const applyRatio = (r: number) => {
      const ratio = Math.min(0.85, Math.max(0.15, r));
      viewer.container.style.flex = `${ratio} 1 0`;
      koViewer.container.style.flex = `${1 - ratio} 1 0`;
      return ratio;
    };
    /** 두 보기에 같은 배율: 둘 다 폭에 들어가는 쪽으로 (스크롤 맞추기를 위해 배율은 같게) */
    const fitBoth = () => {
      if (!koViewer.pdf || document.body.dataset.split !== 'both') return viewer.fitWidth();
      const first = viewer.pages[0];
      if (!first) return;
      const scale = Math.min(viewer.container.clientWidth - 40, koViewer.container.clientWidth - 40) / first.baseWidth;
      viewer.setScale(scale);
      koViewer.setScale(viewer.scale);
      window.dispatchEvent(new CustomEvent('app:zoom-changed'));
    };
    applyRatio(Number(localStorage.getItem(RATIO_KEY)) || 0.5);
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const box = (handle.parentElement as HTMLElement).getBoundingClientRect();
      const sidebar = document.getElementById('sidebar')!;
      const usable = box.width - (document.body.classList.contains('sidebar-hidden') ? 0 : sidebar.offsetWidth) - handle.offsetWidth;
      document.body.classList.add('resizing');
      const move = (ev: MouseEvent) => {
        localStorage.setItem(RATIO_KEY, String(applyRatio((ev.clientX - box.left) / usable)));
      };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.classList.remove('resizing');
        fitBoth();
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    handle.addEventListener('dblclick', () => {
      localStorage.setItem(RATIO_KEY, String(applyRatio(0.5)));
      fitBoth();
    });

    // ---- 스크롤 맞추기 (두 보기는 쪽 크기·배율이 같아서 스크롤 위치를 그대로 맞추면 된다) ----
    let syncing = false;
    const sync = (from: HTMLElement, to: HTMLElement) => () => {
      if (syncing || document.body.dataset.split !== 'both') return;
      syncing = true;
      to.scrollTop = from.scrollTop;
      to.scrollLeft = from.scrollLeft;
      requestAnimationFrame(() => (syncing = false));
    };
    viewer.container.addEventListener('scroll', sync(viewer.container, koViewer.container));
    koViewer.container.addEventListener('scroll', sync(koViewer.container, viewer.container));

    /** 아직 번역하지 않은 쪽 (흐리게 + '번역 대기/번역 중' 표시) */
    let pending = new Set<number>();
    const markPending = (page: { index: number; div: HTMLDivElement }) => {
      page.div.querySelector('.ko-pending')?.remove();
      if (!pending.has(page.index)) return;
      const now = info?.live?.stage === 'translate' && info.live.currentPage === page.index;
      const label = info?.status === 'translating' || info?.status === 'glossary' ? (now ? '이 쪽을 번역하는 중…' : '번역 대기 중') : '아직 번역하지 않은 쪽';
      const d = document.createElement('div');
      d.className = `ko-pending${now ? ' now' : ''}`;
      d.innerHTML = `<span>${label}</span>`;
      page.div.appendChild(d);
    };
    koViewer.onPageCreated(markPending);

    /** 번역문으로 덮은 영역 안에 남아 있는 원문 글자는 화면엔 안 보이므로 선택·복사되지 않게 숨긴다 */
    let covers: Cover[] = [];
    const hideCovered = (p: { index: number; div: HTMLDivElement; textLayer: HTMLDivElement }) => {
      const mine = covers.filter((c) => c.page === p.index);
      if (!mine.length) return;
      // 위치를 모두 먼저 읽고 나서 한꺼번에 숨긴다. 읽기·숨기기를 번갈아 하면 숨길 때마다 화면 배치를
      // 다시 계산해야 해서(글자 조각이 수백 개면 몇 초) 그동안 앱이 멈춘다.
      const box = p.div.getBoundingClientRect();
      const spans = [...p.textLayer.querySelectorAll<HTMLElement>('span')];
      const rects = spans.map((s) => s.getBoundingClientRect());
      const hide = spans.filter((_, i) => {
        const r = rects[i];
        if (!r.width) return false;
        const cx = (r.left + r.width / 2 - box.left) / box.width;
        const cy = (r.top + r.height / 2 - box.top) / box.height;
        return isCovered(spans[i].textContent ?? '', cx, cy, mine);
      });
      for (const s of hide) s.classList.add('covered-orig');
    };
    koViewer.onTextLayer(hideCovered);
    const refreshPendingMarks = () => koViewer.pages.forEach(markPending);

    // ---- 번역본 불러오기·내리기 ----
    // 한 번에 하나씩 차례로 한다. 같은 문서를 또 불러 달라고 하면 기다리는 것 하나로 합치고, 다른 문서의 것은 따로 줄 세운다.
    // 불러오는 사이에 다른 문서를 열었으면 화면에 넣지 않는다 (예전에는 앞 논문의 번역본이 새 논문 옆에 나오거나, 새 논문의 번역본이 빠질 수 있었다)
    let chain: Promise<void> = Promise.resolve();
    const inOrder = (job: () => Promise<void>): Promise<void> => {
      const p = chain.catch(() => undefined).then(job);
      chain = p;
      return p;
    };
    const waiting = new Map<string, Promise<void>>();
    /** 쪽 하나가 끝날 때마다 다시 불러왔는지 보는 값 */
    let shownDone = -1;

    const unloadNow = async () => {
      loadedFor = null;
      await koViewer.close();
      toggle.hidden = true;
      setSplit('orig');
      bus.emit('translation:cleared', undefined);
    };
    const loadNow = async (docId: string) => {
      if (!isCurrent(docId)) return;
      const t = await api.openTranslation(docId);
      if (!t || !isCurrent(docId)) return;
      const first = loadedFor !== docId;
      const top = viewer.container.scrollTop;
      const left = viewer.container.scrollLeft;
      pending = new Set(t.pendingPages);
      covers = t.covers ?? [];
      await koViewer.load(t.data, !first);
      if (!isCurrent(docId)) return unloadNow();
      koViewer.setScale(viewer.scale);
      loadedFor = docId;
      toggle.hidden = false;
      if (first) setSplit((localStorage.getItem(`${SPLIT_KEY}.${docId}`) as Split) || 'both');
      // 다시 불러와도 보던 곳 그대로
      koViewer.container.scrollTop = top;
      koViewer.container.scrollLeft = left;
      bus.emit('translation:loaded', { docId, links: t.links, covers });
    };
    const loadTranslation = (docId: string): Promise<void> => {
      let p = waiting.get(docId);
      if (!p) {
        p = inOrder(() => {
          waiting.delete(docId);
          return loadNow(docId);
        });
        waiting.set(docId, p);
      }
      return p;
    };

    // ---- 진행 표시 ----
    const usageText = (i: TranslationInfo) => {
      const u = i.usage;
      if (!u.count) return '';
      const tok = fmtTokens(u.input + u.output + u.cacheRead + u.cacheWrite);
      return `지금까지 토큰 ${tok} · ${provider === 'cli' ? `API였다면 약 ${fmtUsd(u.costUsd)}` : `약 ${fmtUsd(u.costUsd)}`}`;
    };
    /** 전체 진행률(0~1): 문장 수 기준. 실시간 정보가 없으면 쪽 수 기준 */
    const fraction = (i: TranslationInfo) =>
      i.live?.stage === 'translate' && i.live.sentTotal ? i.live.sentDone / i.live.sentTotal : i.totalPages ? i.donePages / i.totalPages : 0;
    const fmtTime = (ms: number) => {
      const s = Math.max(0, Math.round(ms / 1000));
      return s >= 3600 ? `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    /** 본문 분석 중이면 그 진행 */
    const extractOf = (i: TranslationInfo | null) => (i?.live?.stage === 'extract' ? { page: i.live.sentDone, total: i.live.sentTotal || 1, startedAt: i.live.stageStartedAt } : undefined);
    /** 줄에서 차례(또는 다시 시도할 때)를 기다리는 중 */
    const isWaiting = (i: TranslationInfo | null) => !!i?.job && !i.job.running;
    /** 맡기기 전의 예상 */
    let estimate: (Awaited<ReturnType<typeof api.translationEstimate>> & { docId: string }) | null = null;

    const updateButton = () => {
      const i = info;
      const extracting = extractOf(i);
      const starting = !!i?.job?.running && !['glossary', 'translating', 'rendering'].includes(i.status);
      const busy = starting || (!!i && ['glossary', 'translating', 'rendering'].includes(i.status));
      btn.classList.toggle('busy', busy);
      const pct = i ? Math.round(fraction(i) * 100) : 0;
      btn.style.setProperty('--pct', `${i?.status === 'translating' ? pct : 0}%`);
      btn.classList.toggle('indeterminate', starting || i?.status === 'glossary' || i?.status === 'rendering');
      // 보기 전환(원문·나란히·한국어)과 헷갈리지 않게, 이 버튼은 "번역본"을 만드는 일만 가리킨다
      btn.querySelector('.lbl')!.textContent = extracting
        ? '분석 중…'
        : isWaiting(i)
          ? i!.job!.hold ? '번역 기다리는 중' : '번역 대기'
        : starting
          ? '번역 시작 중…'
        : !i || i.status === 'none'
          ? '번역본 만들기'
          : i.status === 'translating'
            ? `번역 중 ${pct}%`
            : i.status === 'glossary'
              ? '용어집 만드는 중…'
              : i.status === 'rendering'
                ? '번역본 만드는 중…'
                : i.status === 'review'
                  ? '용어집 확인'
                  : i.status === 'done'
                    ? '번역본 ✓'
                    : i.status === 'canceled'
                      ? `이어서 번역 (${pct}%)`
                      : '번역 오류';
      btn.classList.toggle('attention', i?.status === 'review' || i?.status === 'error');
      btn.title = busy ? '눌러서 진행 상황 보기' : i?.status === 'done' ? '번역본 정보·다시 번역 (Ctrl+T)' : '한국어 번역본 만들기 (Ctrl+T)';
    };

    /** 단계 목록 + 막대 + 숫자 */
    const progressHtml = (i: TranslationInfo) => {
      const extracting = extractOf(i);
      const stage = extracting ? 'extract' : i.status === 'glossary' ? 'glossary' : i.status === 'rendering' ? 'render' : i.status === 'translating' ? 'translate' : '';
      const order = ['extract', 'glossary', 'translate', 'render'];
      const idx = order.indexOf(stage);
      const names = ['① 본문 분석', '② 용어집 만들기', '③ 쪽 번역', '④ 번역본 PDF 만들기'];
      const steps = order
        .map((s, k) => `<li class="${k < idx ? 'done' : k === idx ? 'now' : ''}">${k < idx ? '✓' : k === idx ? '●' : '○'} ${names[k]}</li>`)
        .join('');
      const startedAt = extracting?.startedAt ?? i.live?.stageStartedAt ?? Date.now();
      let bar = '<div class="tr-progress indeterminate"><div></div></div>';
      let line = '';
      if (stage === 'extract' && extracting) {
        const f = extracting.page / extracting.total;
        bar = `<div class="tr-progress"><div style="width:${Math.round(f * 100)}%"></div></div>`;
        line = `${extracting.page} / ${extracting.total}쪽 분석 중`;
      } else if (stage === 'translate' || i.status === 'canceled' || i.status === 'error') {
        const f = fraction(i);
        bar = `<div class="tr-progress"><div style="width:${(f * 100).toFixed(1)}%"></div></div>`;
        const l = i.live;
        line = l && l.sentTotal
          ? `${l.currentPage ? `${l.currentPage}쪽 번역 중 · ` : ''}문장 ${l.sentDone} / ${l.sentTotal} · <b>${Math.round(f * 100)}%</b>`
          : `${i.donePages} / ${i.totalPages}쪽 · <b>${Math.round(f * 100)}%</b>`;
      } else if (stage === 'glossary') {
        line = '논문 앞부분을 읽고 핵심 용어를 고르는 중 (보통 20초~1분)';
      } else if (stage === 'render') {
        line = '번역문을 원본 레이아웃에 배치하는 중';
      }
      const timing = stage
        ? `<span class="tr-elapsed" data-since="${startedAt}">경과 ${fmtTime(Date.now() - startedAt)}</span>${
            stage === 'translate' && i.live?.etaMs != null ? ` · 남은 시간 약 ${fmtTime(i.live.etaMs)}` : stage === 'translate' ? ' · 남은 시간 계산 중…' : ''}`
        : '';
      const tokens = usageText(i);
      return `<ul class="tr-steps">${steps}</ul>${bar}<p class="tr-line">${line}</p><p class="tr-meta">${timing}${tokens ? `${timing ? ' · ' : ''}${escapeHtml(tokens)}` : ''}</p>`;
    };
    // 경과 시간은 1초마다 다시 쓴다 (서버 이벤트가 없어도 움직이게)
    setInterval(() => {
      document.querySelectorAll<HTMLElement>('.tr-elapsed[data-since]').forEach((e) => {
        e.textContent = `경과 ${fmtTime(Date.now() - Number(e.dataset.since))}`;
      });
    }, 1000);

    const button = (label: string, act: string, primary = false) =>
      `<button type="button" data-act="${act}"${primary ? ' class="primary"' : ''}>${label}</button>`;

    /** 용어집 표: 원문 | 번역 | 지우기. (예전엔 "원문 => 번역" 글을 직접 고쳐야 했다) */
    const glossaryRow = (e: GlossaryEntry) =>
      `<div class="gl-row"><input class="gl-term" value="${escapeHtml(e.term)}" placeholder="원문 용어" aria-label="원문 용어"><span class="gl-arrow">→</span>` +
      `<input class="gl-ko" value="${escapeHtml(e.ko)}" placeholder="번역 (원문 그대로 두려면 원문)" aria-label="번역"><button type="button" class="icon gl-del" title="이 용어 빼기" aria-label="빼기">✕</button></div>`;
    const glossaryTable = (g: GlossaryEntry[]) =>
      `<div class="gl-table" name="glossary"><div class="gl-head"><span>원문</span><span></span><span>번역할 때 쓸 말</span><span></span></div>${g.map(glossaryRow).join('')}</div>
       <button type="button" class="link-btn" data-gl="add">＋ 용어 추가</button>`;
    const readGlossary = (): GlossaryEntry[] =>
      [...body.querySelectorAll<HTMLElement>('.gl-row')]
        .map((r) => ({ term: r.querySelector<HTMLInputElement>('.gl-term')!.value.trim(), ko: r.querySelector<HTMLInputElement>('.gl-ko')!.value.trim() }))
        .filter((e) => e.term)
        .map((e) => ({ term: e.term, ko: e.ko || e.term }));
    /** 남은 번역 예상: "9쪽 · 약 4분 · API 기준 약 $0.74" */
    const estimateHtml = (e: { pages: number; minutes: number; usd: number; rough?: boolean } | null | undefined, more: boolean) => {
      if (!e || !e.pages) return '';
      const money = provider === 'cli' ? `구독 한도에서 차감 (API였다면 약 $${e.usd.toFixed(2)})` : `약 $${e.usd.toFixed(2)}`;
      return `<div class="tr-estimate"><b>${more ? '남은 ' : ''}${e.pages}쪽 · 약 ${e.minutes}분</b><span>${money}${e.rough ? ' · 쪽 수로 어림한 값' : ''}</span></div>`;
    };
    const estimateText = (i: TranslationInfo) => estimateHtml(i.estimate, !!i.donePages);
    const jobsButton = () => button('번역 작업 보기', 'jobs');

    const renderDialog = () => {
      const i = info;
      const doc = ctx.currentDoc();
      if (!i || !doc || i.docId !== doc.id) return;
      dlgDoc = i.docId;
      if (isWaiting(i)) {
        const { ahead, hold } = i.job!;
        body.innerHTML = hold
          ? `<p>${escapeHtml(holdText(hold))}</p>`
          : `<p>번역을 기다리고 있어요${ahead ? ` (앞에 ${ahead}편)` : ''}. 한 편씩 차례로 번역하고, 차례가 되면 저절로 시작해요.</p>`;
        if (i.donePages) body.innerHTML += `<p class="hint">이미 ${i.donePages}쪽을 번역했어요. 나머지 쪽만 이어서 번역해요.</p>`;
        actions.innerHTML = button('기다리는 번역에서 빼기', 'cancel') + jobsButton() + '<span class="spacer"></span>' + (hold ? button('지금 다시 시도', 'retry') : '') + button('닫기', 'close', true);
        return;
      }
      if (i.job?.running && !['glossary', 'translating', 'rendering'].includes(i.status)) {
        body.innerHTML = `<p>본문을 분석하고 있어요. 다른 논문을 보거나 창을 최소화해도 계속돼요.</p>${progressHtml(i)}`;
        actions.innerHTML = button('번역 멈추기', 'cancel') + jobsButton() + button('닫기', 'close', true);
        return;
      }
      const cost = provider === 'cli' ? '내 Claude 구독으로 번역해요 (구독 한도에서 차감).' : 'API 키로 번역해요 (쓴 만큼 결제).';
      const progress = progressHtml(i);
      let html = '';
      let acts = '';
      switch (i.status) {
        case 'none':
          html = `<p>레이아웃을 그대로 둔 <b>한국어 번역본</b>을 만들어 원문 옆에 나란히 보여 드려요.</p>
            <p>시작하면 <b>용어집을 만들고 번역본까지 이어서</b> 해요. 다른 논문을 보거나 창을 최소화해도 계속되고, 끝나면 알려 드려요. 이미 맡긴 번역이 있으면 차례를 기다려요.</p>
            ${estimate?.docId === i.docId ? estimateHtml(estimate, false) : ''}
            <label class="check"><input type="checkbox" name="excludeRefs" checked> 참고문헌 목록은 번역하지 않기</label>
            <label class="check" title="켜면 용어집이 된 뒤 멈추고, 확인하고 고친 다음 번역을 시작합니다"><input type="checkbox" name="reviewFirst"> 용어집을 확인한 뒤 번역</label>
            <p class="hint">${cost} 저장 위치: 원본 옆 ${escapeHtml(doc.fileName.replace(/\.pdf$/i, ''))}(KO).pdf · 그림 속 이미지 글자는 아직 번역하지 않아요.</p>`;
          acts = button('닫기', 'close') + button('번역 시작', 'prepare', true);
          break;
        case 'glossary':
          html = `<p>용어집을 만드는 중이에요. 다른 논문을 보거나 창을 최소화해도 계속돼요.</p>${progress}`;
          acts = (i.job ? button('번역 멈추기', 'cancel') + jobsButton() : '') + button('닫기', 'close', true);
          break;
        case 'review':
          html = `<div class="tr-field"><label>분야</label><input name="field" value="${escapeHtml(i.field)}" placeholder="예: 교육공학, 컴퓨터교육, HCI">
              <button type="button" data-act="regen" title="이 분야의 통용 번역어로 용어집을 다시 만듭니다">이 분야로 다시 만들기</button></div>
            <p class="hint">이 분야에서 통용되는 번역어로 골랐어요.${i.fieldTermCount ? ` 직접 고친 용어 ${i.fieldTermCount}개를 반영했어요.` : ''} 여기서 고친 말은 같은 분야의 다음 논문에도 써요.</p>
            ${glossaryTable(i.glossary)}
            ${estimateText(i)}
            ${i.donePages ? `<p class="hint">이미 ${i.donePages}쪽을 번역했어요. 나머지 쪽만 이어서 번역해요.</p>` : ''}
            <p class="hint">${cost}</p>`;
          acts = button('번역 기록 지우기', 'delete') + '<span class="spacer"></span>' + button('닫기', 'close') + button(i.donePages ? '이어서 번역' : '이대로 번역 시작', 'start', true);
          break;
        case 'translating':
          html = `<p>번역 중이에요. 창을 닫아도 계속되고, 위쪽 버튼에 진행이 보여요. 끝난 쪽은 바로 나란히 보여요.</p>${progress}`;
          acts = button('번역 멈추기', 'cancel') + jobsButton() + button('닫기', 'close', true);
          break;
        case 'rendering':
          html = `<p>번역이 끝나 번역본 PDF를 만드는 중입니다…</p>${progress}`;
          acts = button('닫기', 'close', true);
          break;
        case 'canceled':
          html = `<p>번역을 멈췄어요. 번역한 쪽은 저장돼 있어 이어서 할 수 있어요.</p>${estimateText(i)}${progress}`;
          acts = button('번역 기록 지우기', 'delete') + '<span class="spacer"></span>' + button('닫기', 'close') + button('이어서 번역', 'resume', true);
          break;
        case 'error':
          html = `<p>번역하지 못했습니다. 번역한 쪽은 저장돼 있어 이어서 할 수 있습니다.</p>${estimateText(i)}${progress}<details><summary>자세히</summary><div class="tr-err">${escapeHtml(i.error ?? '')}</div></details>`;
          acts = button('번역 기록 지우기', 'delete') + '<span class="spacer"></span>' + button('닫기', 'close') + button('다시 시도', 'resume', true);
          break;
        case 'done':
          html = `<p>번역본을 만들었습니다.</p><p class="hint">${escapeHtml(i.outPath)}</p><p class="hint">${escapeHtml(usageText(i))}</p>
            <p>위쪽 [원문 | 나란히 | 한국어]로 보기를 바꿀 수 있어요. 한쪽에 칠하거나 메모하면 다른 쪽 같은 문장에도 함께 표시돼요.</p>`;
          if (i.extractOutdated)
            html += `<div class="tr-upgrade"><p><b>표 안의 글도 번역할 수 있습니다.</b> 이 번역본은 예전 방식으로 만들어 표의 칸을 문단처럼 묶어 번역했습니다.
              새 방식은 표를 칸 단위로 나눠 번역합니다.</p>
              <p class="hint">이미 번역한 문장은 그대로 다시 쓰고, 새로 나뉜 표 칸만 Claude에게 보냅니다 (사용량 조금). 표 부분에 칠한 번역본 쪽 하이라이트는 위치가 조금 어긋날 수 있습니다.</p></div>`;
          acts = button('번역본 지우기', 'delete') + '<span class="spacer"></span>' + button('닫기', 'close', !i.extractOutdated) + (i.extractOutdated ? button('표까지 다시 번역', 'upgrade', true) : '');
          break;
      }
      body.innerHTML = html;
      actions.innerHTML = acts;
    };

    const refresh = async () => {
      const doc = ctx.currentDoc();
      if (!doc) return;
      provider = (await api.getSettings()).claudeProvider;
      const i = await api.translationInfo(doc.id);
      if (i.status === 'none') estimate = { ...(await api.translationEstimate(doc.id, isCurrent(doc.id) ? (viewer.pdf?.numPages ?? 0) : 0)), docId: doc.id };
      apply(i);
    };
    /** 받은 상태를 화면에. 지금 연 문서의 것이 아니면 넣지 않는다 */
    const apply = (i: TranslationInfo) => {
      if (!isCurrent(i.docId)) return;
      info = i;
      updateButton();
      if (dlg.open) renderDialog();
    };

    const open = async () => {
      const doc = ctx.currentDoc();
      if (!doc) return;
      await refresh();
      if (!isCurrent(doc.id) || info?.docId !== doc.id) return;
      renderDialog();
      if (!dlg.open) showSheet(dlg);
    };
    // close 이벤트는 늦게 온다: 그사이 다른 문서의 창으로 다시 열렸으면 그대로 둔다
    dlg.addEventListener('close', () => {
      if (!dlg.open) dlgDoc = null;
    });

    /** 문서마다 한 번에 하나의 일만 (단추를 거듭 눌러 겹쳐 시작하지 않게). 실패하면 어느 문서의 무엇이 왜 안 됐는지 알린다 */
    const working = new Set<string>();
    const work = async (doc: DocumentRecord, what: string, job: () => Promise<void>) => {
      if (working.has(doc.id)) return;
      working.add(doc.id);
      try {
        await job();
      } catch (err) {
        console.error(`[translate] ${what}`, doc.id, err);
        toast({ title: what, text: `${doc.fileName}: ${reasonOf(err)}`, kind: 'warn', timeout: 15000 });
      } finally {
        working.delete(doc.id);
        if (isCurrent(doc.id)) await refresh().catch((err) => console.error('[translate] 상태를 읽지 못함', err));
      }
    };
    /** 보고 있는 쪽부터 번역하게 (그 문서를 보고 있을 때만) */
    const focusHere = async (docId: string) => {
      if (isCurrent(docId)) await api.focusTranslation(docId, viewer.currentPage());
    };
    const closeFor = (docId: string) => {
      if (dlg.open && dlgDoc === docId) dlg.close();
    };

    body.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      if (t.closest('.gl-del')) t.closest('.gl-row')?.remove();
      if (t.closest('[data-gl=add]')) {
        const table = body.querySelector('.gl-table');
        table?.insertAdjacentHTML('beforeend', glossaryRow({ term: '', ko: '' }));
        table?.querySelector<HTMLInputElement>('.gl-row:last-child .gl-term')?.focus();
      }
    });

    actions.addEventListener('click', async (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      const doc = ctx.currentDoc();
      if (!act) return;
      if (act === 'close') return dlg.close();
      // 창이 보여 주는 문서와 지금 연 문서가 다르면 아무것도 하지 않는다 (논문을 바꾸면 창을 닫지만, 한 번 더 막는다)
      if (!doc || doc.id !== dlgDoc || info?.docId !== doc.id) return dlg.close();
      const docId = doc.id;
      const now = info;
      if (act === 'jobs') {
        dlg.close();
        bus.emit('translation:jobs', undefined);
      } else if (act === 'retry') {
        await api.retryTranslations();
      } else if (act === 'prepare' || act === 'resume' || act === 'upgrade') {
        const checked = (name: string) => body.querySelector<HTMLInputElement>(`[name=${name}]`)?.checked;
        const reviewFirst = act === 'prepare' && !!checked('reviewFirst');
        await work(doc, '번역을 맡기지 못했어요', async () => {
          await focusHere(docId);
          await api.queueTranslation([docId], act === 'prepare' ? { excludeRefs: checked('excludeRefs') ?? true, reviewFirst } : { upgrade: act === 'upgrade' });
          if (!reviewFirst) closeFor(docId); // 진행은 위쪽 버튼과 번역 작업 표시에. 번역된 쪽은 바로 나란히 보인다
          await refresh();
          const ahead = isCurrent(docId) ? (info?.job?.ahead ?? 0) : 0;
          if (ahead) toast({ title: '번역을 맡겼어요', text: `앞의 ${ahead}편이 끝나면 저절로 시작해요.`, kind: 'ok', actions: [{ label: '번역 작업 보기', run: () => bus.emit('translation:jobs', undefined) }], timeout: 8000 });
        });
      } else if (act === 'start') {
        const glossary = readGlossary();
        const field = body.querySelector<HTMLInputElement>('[name=field]')?.value.trim() ?? '';
        await work(doc, '번역을 시작하지 못했어요', async () => {
          await focusHere(docId);
          await api.startTranslation(docId, glossary, field);
          closeFor(docId);
          await refresh();
        });
      } else if (act === 'regen') {
        // 분야를 바꿔 용어집 다시 만들기 (분석 결과는 그대로 쓴다)
        const field = body.querySelector<HTMLInputElement>('[name=field]')?.value.trim() ?? '';
        await work(doc, '용어집을 다시 만들지 못했어요', async () => {
          apply({ ...now, status: 'glossary', live: { stage: 'glossary', stageStartedAt: Date.now(), sentDone: 0, sentTotal: 0, currentPage: 0, etaMs: null } });
          apply(await api.regenerateGlossary(docId, field));
        });
      } else if (act === 'cancel') {
        await api.cancelTranslation(docId);
      } else if (act === 'delete') {
        if (!(await appConfirm(`번역 기록과 번역본 PDF를 지울까요? 번역본 쪽 하이라이트·메모도 지워집니다. (원문 쪽은 남습니다)\n\n${doc.fileName}`, { ok: '지우기', danger: true }))) return;
        await work(doc, '번역본을 지우지 못했어요', async () => {
          await api.deleteTranslation(docId);
          await inOrder(async () => {
            if (loadedFor === docId) await unloadNow();
          });
          bus.emit('annotations:changed', { docId });
        });
      }
    });

    // 다른 논문을 보거나 라이브러리에 있을 때 용어집이 다 되거나 번역이 끝나면 알린다. 실패는 무엇을 보고 있든 알린다
    const goTo = (docId: string, label: string) => ({
      label,
      primary: true,
      run: () =>
        void (async () => {
          const doc = (await api.listLibrary()).find((x) => x.doc.id === docId)?.doc;
          if (!doc) return;
          try {
            await ctx.openPath(doc.path);
          } catch (err) {
            return void toast({ title: '논문을 열지 못했어요', text: reasonOf(err), kind: 'warn' });
          }
          bus.emit('translation:show', { docId, dialog: label !== '번역본 보기' });
        })(),
    });
    const lastStatus = new Map<string, TranslationStatus>();
    const tellElsewhere = async (i: TranslationInfo) => {
      const was = lastStatus.get(i.docId);
      lastStatus.set(i.docId, i.status);
      const ready = was === 'glossary' && i.status === 'review';
      const done = !!was && was !== 'done' && i.status === 'done';
      if (isCurrent(i.docId) || !(ready || done)) return;
      const doc = (await api.listLibrary()).find((x) => x.doc.id === i.docId)?.doc;
      if (!doc) return;
      toast({
        title: ready ? '용어집을 확인해 주세요' : '번역이 끝났어요',
        text: ready ? `${doc.fileName} — 확인한 뒤 번역을 시작할 수 있어요.` : doc.fileName,
        kind: 'ok',
        actions: [goTo(i.docId, ready ? '확인하러 가기' : '번역본 보기')],
        timeout: 20000,
      });
    };
    api.onTranslationFailure((f) => {
      toast({ title: f.title, text: `${f.fileName}: ${f.why}`, kind: 'warn', actions: isCurrent(f.docId) ? undefined : [goTo(f.docId, '이 논문 열기')], timeout: 20000 });
    });

    api.onTranslationEvent(async (i) => {
      void tellElsewhere(i).catch((err) => console.warn('[translate] 알리지 못함', err));
      if (!isCurrent(i.docId)) return;
      const was = info?.status;
      apply(i);
      refreshPendingMarks();
      // 쪽 하나가 끝날 때마다(또는 완료 시) 번역본을 다시 불러와 그 쪽을 바로 보여 준다
      // 번역을 시작할 때도 한 번 불러와, 아직 번역하지 않은 쪽을 '번역 대기'로 나란히 보여 준다
      if ((i.donePages !== shownDone && i.donePages > 0) || (i.status === 'done' && was !== 'done') || (i.status === 'translating' && was !== 'translating')) {
        shownDone = i.donePages;
        await loadTranslation(i.docId).catch((err) => console.error('[translate] 번역본을 불러오지 못함', err));
      }
    });

    // 번역 중에는 지금 보고 있는 쪽을 알려 그 쪽부터 번역하게 한다
    let focusTimer: ReturnType<typeof setTimeout> | null = null;
    const reportFocus = () => {
      const doc = ctx.currentDoc();
      if (!doc || info?.docId !== doc.id || info.status !== 'translating') return;
      if (focusTimer) clearTimeout(focusTimer);
      focusTimer = setTimeout(() => void focusHere(doc.id), 400);
    };
    viewer.container.addEventListener('scroll', reportFocus);
    koViewer.container.addEventListener('scroll', reportFocus);

    btn.addEventListener('click', () => void open());
    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'translate') void open();
    });

    /** 문서를 연 뒤 번역 상태를 읽고 번역본을 불러오는 일 */
    let ready: Promise<void> = Promise.resolve();
    bus.on('document:opened', ({ doc }) => {
      // 앞 논문의 창·상태·번역본을 바로 치운다 (새 논문 것은 아래에서 새로 읽는다)
      if (dlg.open && dlgDoc !== doc.id) dlg.close();
      if (info?.docId !== doc.id) {
        info = null;
        shownDone = -1;
        updateButton();
      }
      if (loadedFor !== doc.id) {
        toggle.hidden = true;
        setSplit('orig');
      }
      ready = (async () => {
        await inOrder(async () => {
          if (loadedFor && !isCurrent(loadedFor)) await unloadNow();
        });
        await refresh();
        if (!isCurrent(doc.id) || info?.docId !== doc.id) return;
        shownDone = info.donePages;
        if (info.status === 'done' || info.donePages > 0 || info.status === 'translating') await loadTranslation(doc.id);
      })();
      ready.catch((err) => console.error('[translate] 번역본을 불러오지 못함', err));
    });
    // 라이브러리의 번역 표시를 눌러서 연 경우
    bus.on('translation:show', async ({ docId, dialog }) => {
      try {
        await ready;
      } catch (err) {
        toast({ title: '번역본을 불러오지 못했어요', text: reasonOf(err), kind: 'warn' });
      }
      if (ctx.currentDoc()?.id !== docId) return;
      if (koViewer.pdf && loadedFor === docId) setSplit('both');
      if (dialog) await open();
    });
    bus.on('document:closed', () => {
      if (dlg.open) dlg.close();
      info = null;
      loadedFor = null;
      shownDone = -1;
      toggle.hidden = true;
      document.body.dataset.split = 'orig';
      updateButton();
    });
    document.body.dataset.split = 'orig';
  },
};
