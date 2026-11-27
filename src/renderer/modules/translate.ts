// 3단계 번역 화면: [번역] → 본문 분석 → 용어집 확인·수정 → 쪽 단위 번역(진행률·취소·이어하기) → 원문·번역 나란히 보기.
import { fmtTokens, fmtUsd } from '../../shared/pricing';
import type { GlossaryEntry, TranslationInfo } from '../../shared/translation';
import { extractForTranslation } from '../translate-extract';
import { appConfirm, escapeHtml } from '../ui';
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
    let info: TranslationInfo | null = null;
    let loadedFor: string | null = null;
    let provider: 'cli' | 'api' = 'cli';

    // ---- 보기 전환 ----
    const setSplit = (s: Split) => {
      if (!koViewer.pdf) s = 'orig';
      document.body.dataset.split = s;
      toggle.querySelectorAll<HTMLElement>('[data-split]').forEach((b) => b.classList.toggle('active', b.dataset.split === s));
      const doc = ctx.currentDoc();
      if (koViewer.pdf && doc) localStorage.setItem(`${SPLIT_KEY}.${doc.id}`, s);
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
    let covers: Array<{ page: number; x: number; y: number; w: number; h: number }> = [];
    const hideCovered = (p: { index: number; div: HTMLDivElement; textLayer: HTMLDivElement }) => {
      const mine = covers.filter((c) => c.page === p.index);
      if (!mine.length) return;
      // 위치를 모두 먼저 읽고 나서 한꺼번에 숨긴다. 읽기·숨기기를 번갈아 하면 숨길 때마다 화면 배치를
      // 다시 계산해야 해서(글자 조각이 수백 개면 몇 초) 그동안 앱이 멈춘다.
      const box = p.div.getBoundingClientRect();
      const spans = [...p.textLayer.querySelectorAll<HTMLElement>('span')].filter((s) => !/[가-힣]/.test(s.textContent ?? '')); // 한글 줄은 그려 넣은 번역
      const rects = spans.map((s) => s.getBoundingClientRect());
      const hide = spans.filter((_, i) => {
        const r = rects[i];
        if (!r.width) return false;
        const cx = (r.left + r.width / 2 - box.left) / box.width;
        const cy = (r.top + r.height / 2 - box.top) / box.height;
        return mine.some((c) => cx >= c.x && cx <= c.x + c.w && cy >= c.y && cy <= c.y + c.h);
      });
      for (const s of hide) s.classList.add('covered-orig');
    };
    koViewer.onTextLayer(hideCovered);
    const refreshPendingMarks = () => koViewer.pages.forEach(markPending);

    let loading: Promise<void> | null = null;
    let again = false;
    const loadTranslation = async (docId: string): Promise<void> => {
      if (loading) {
        again = true; // 불러오는 중에 또 요청이 오면 끝난 뒤 한 번 더
        return loading;
      }
      loading = (async () => {
        const t = await api.openTranslation(docId);
        if (!t || ctx.currentDoc()?.id !== docId) return;
        const first = loadedFor !== docId;
        const top = viewer.container.scrollTop;
        const left = viewer.container.scrollLeft;
        pending = new Set(t.pendingPages);
        covers = t.covers ?? [];
        await koViewer.load(t.data, !first);
        koViewer.setScale(viewer.scale);
        loadedFor = docId;
        toggle.hidden = false;
        if (first) setSplit((localStorage.getItem(`${SPLIT_KEY}.${docId}`) as Split) || 'both');
        // 다시 불러와도 보던 곳 그대로
        koViewer.container.scrollTop = top;
        koViewer.container.scrollLeft = left;
        bus.emit('translation:loaded', { docId, links: t.links });
      })();
      try {
        await loading;
      } finally {
        loading = null;
      }
      if (again) {
        again = false;
        await loadTranslation(docId);
      }
    };
    /** 쪽 번역이 끝나 번역본이 바뀌었을 때 */
    let shownDone = -1;
    const unload = async () => {
      await koViewer.close();
      loadedFor = null;
      toggle.hidden = true;
      setSplit('orig');
      bus.emit('translation:cleared', undefined);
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
    /** 본문 추출은 화면에서 하므로 여기서 따로 센다 */
    let extracting: { page: number; total: number; startedAt: number } | null = null;

    const updateButton = () => {
      const i = info;
      const busy = !!extracting || (!!i && ['glossary', 'translating', 'rendering'].includes(i.status));
      btn.classList.toggle('busy', busy);
      const pct = i ? Math.round(fraction(i) * 100) : 0;
      btn.style.setProperty('--pct', `${i?.status === 'translating' ? pct : 0}%`);
      btn.classList.toggle('indeterminate', !!extracting || i?.status === 'glossary' || i?.status === 'rendering');
      btn.querySelector('.lbl')!.textContent = extracting
        ? '번역 준비 중…'
        : !i || i.status === 'none'
          ? '번역'
          : i.status === 'translating'
            ? `번역 ${pct}%`
            : i.status === 'glossary'
              ? '용어집 만드는 중…'
              : i.status === 'rendering'
                ? '번역본 만드는 중…'
                : i.status === 'review'
                  ? '번역 (용어집 확인)'
                  : i.status === 'done'
                    ? '번역 ✓'
                    : i.status === 'canceled'
                      ? `번역 (멈춤 ${pct}%)`
                      : '번역 (오류)';
      btn.title = busy ? '눌러서 진행 상황 보기' : '논문 전체 번역 (Ctrl+T)';
    };

    /** 단계 목록 + 막대 + 숫자 */
    const progressHtml = (i: TranslationInfo) => {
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

    const glossaryText = (g: GlossaryEntry[]) => g.map((e) => `${e.term} => ${e.ko}`).join('\n');
    const parseGlossary = (s: string): GlossaryEntry[] =>
      s
        .split('\n')
        .map((l) => l.split('=>'))
        .filter((p) => p.length >= 2 && p[0].trim())
        .map((p) => ({ term: p[0].trim(), ko: p.slice(1).join('=>').trim() || p[0].trim() }));

    const renderDialog = () => {
      const i = info;
      const doc = ctx.currentDoc();
      if (!i || !doc) return;
      const cost = provider === 'cli'
        ? '구독(Claude Code)으로 번역하며, 사용량은 구독 한도에서 차감됩니다. 긴 논문은 한도를 꽤 씁니다.'
        : 'API 키로 번역하며, 쓴 만큼 요금이 나갑니다.';
      const progress = progressHtml(i);
      let html = '';
      let acts = '';
      switch (i.status) {
        case 'none':
          html = `<p>원본 레이아웃을 그대로 둔 한국어 번역본 PDF를 만듭니다. 원본과 같은 폴더에 <b>${escapeHtml(doc.fileName.replace(/\.pdf$/i, ''))}(KO).pdf</b>로 저장되고, 원문 옆에 나란히 보입니다.</p>
            <p class="hint">${cost} 먼저 용어집을 만들어 보여 드리고, 확인하신 뒤에 번역을 시작합니다.</p>
            <label class="check"><input type="checkbox" name="excludeRefs" checked> 참고문헌 목록은 번역하지 않기</label>
            <p class="hint">그림 안의 글자 중 이미지로 된 것은 이번 버전에서 번역하지 않습니다.</p>`;
          acts = button('닫기', 'close') + button('번역 시작 (용어집 만들기)', 'prepare', true);
          break;
        case 'glossary':
          html = `<p>용어집을 만드는 중입니다. 다 되면 확인할 수 있게 보여 드립니다.</p>${progress}`;
          acts = button('닫기', 'close');
          break;
        case 'review':
          html = `<div class="tr-field"><label>분야</label><input name="field" value="${escapeHtml(i.field)}" placeholder="예: 교육공학, 컴퓨터교육, HCI">
              <button type="button" data-act="regen" title="이 분야의 통용 번역어로 용어집을 다시 만듭니다">이 분야로 다시 만들기</button></div>
            <p class="hint">용어는 이 분야 한국 학계에서 통용되는 번역어로 골랐습니다.${i.fieldTermCount ? ` 이 분야에서 직접 고친 용어 ${i.fieldTermCount}개를 반영했습니다.` : ''} 여기서 고친 용어는 같은 분야의 다음 논문에도 그대로 씁니다.</p>
            <p><b>용어집 확인</b> — 번역에서 이 표기를 따릅니다. 한 줄에 하나씩 <code>원문 => 번역</code> 형식으로 고치거나 지우거나 추가할 수 있습니다. 원문을 그대로 두려면 오른쪽에도 원문을 적으세요.</p>
            <textarea name="glossary" rows="14">${escapeHtml(glossaryText(i.glossary))}</textarea>
            ${i.donePages ? `<p class="hint">이미 ${i.donePages}쪽을 번역했습니다. 이어서 나머지 쪽을 번역합니다.</p>` : ''}
            <p class="hint">${cost}</p>`;
          acts = button('번역 기록 지우기', 'delete') + '<span class="spacer"></span>' + button('닫기', 'close') + button(i.donePages ? '이어서 번역' : '이대로 번역 시작', 'start', true);
          break;
        case 'translating':
          html = `<p>번역 중입니다. 이 창을 닫아도 계속 진행되고, 위쪽 [번역] 버튼에 진행 상황이 보입니다.</p>${progress}`;
          acts = button('번역 멈추기', 'cancel') + button('닫기', 'close', true);
          break;
        case 'rendering':
          html = `<p>번역이 끝나 번역본 PDF를 만드는 중입니다…</p>${progress}`;
          acts = button('닫기', 'close', true);
          break;
        case 'canceled':
          html = `<p>번역을 멈췄습니다. 번역한 쪽은 저장돼 있어 이어서 번역할 수 있습니다.</p>${progress}`;
          acts = button('번역 기록 지우기', 'delete') + '<span class="spacer"></span>' + button('닫기', 'close') + button('이어서 번역', 'resume', true);
          break;
        case 'error':
          html = `<p>번역하지 못했습니다. 번역한 쪽은 저장돼 있어 이어서 할 수 있습니다.</p>${progress}<details><summary>자세히</summary><div class="tr-err">${escapeHtml(i.error ?? '')}</div></details>`;
          acts = button('번역 기록 지우기', 'delete') + '<span class="spacer"></span>' + button('닫기', 'close') + button('다시 시도', 'resume', true);
          break;
        case 'done':
          html = `<p>번역본을 만들었습니다.</p><p class="hint">${escapeHtml(i.outPath)}</p><p class="hint">${escapeHtml(usageText(i))}</p>
            <p>위쪽 [원문 | 나란히 | 번역] 버튼으로 보기를 바꿀 수 있습니다. 한쪽에 하이라이트·메모하면 다른 쪽 같은 문장에도 함께 표시됩니다.</p>`;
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
      info = await api.translationInfo(doc.id);
      updateButton();
      if (dlg.open) renderDialog();
    };

    const open = async () => {
      if (!ctx.currentDoc()) return;
      await refresh();
      renderDialog();
      if (!dlg.open) dlg.showModal();
    };

    actions.addEventListener('click', async (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      const doc = ctx.currentDoc();
      if (!act || !doc) return;
      if (act === 'close') return dlg.close();
      if (act === 'prepare' || act === 'resume') {
        if (act === 'resume' && info && info.glossary.length) {
          await api.focusTranslation(doc.id, viewer.currentPage());
          await api.startTranslation(doc.id, info.glossary, info.field);
          await refresh();
          dlg.close();
          return void loadTranslation(doc.id);
        }
        const excludeRefs = body.querySelector<HTMLInputElement>('[name=excludeRefs]')?.checked ?? true;
        extracting = { page: 0, total: viewer.pdf!.numPages, startedAt: Date.now() };
        const showExtract = () => {
          updateButton();
          if (dlg.open) {
            body.innerHTML = `<p>본문을 분석하는 중입니다.</p>${progressHtml(info!)}`;
            actions.innerHTML = button('닫기', 'close');
          }
        };
        showExtract();
        let pages;
        try {
          pages = await extractForTranslation(viewer.pdf!, { excludeRefs }, (page, total) => {
            extracting = { ...extracting!, page, total };
            showExtract();
          });
        } finally {
          extracting = null;
        }
        info = { ...info!, status: 'glossary', live: { stage: 'glossary', stageStartedAt: Date.now(), sentDone: 0, sentTotal: 0, currentPage: 0, etaMs: null } };
        updateButton();
        renderDialog();
        info = await api.prepareTranslation(doc.id, pages, { excludeRefs });
        updateButton();
        renderDialog();
      } else if (act === 'start') {
        const g = parseGlossary(body.querySelector<HTMLTextAreaElement>('[name=glossary]')!.value);
        const field = body.querySelector<HTMLInputElement>('[name=field]')?.value.trim() ?? '';
        await api.focusTranslation(doc.id, viewer.currentPage());
        await api.startTranslation(doc.id, g, field);
        await refresh();
        dlg.close(); // 번역되는 쪽을 바로 볼 수 있게 창을 닫는다 (진행은 위쪽 버튼에)
        await loadTranslation(doc.id);
      } else if (act === 'regen') {
        // 분야를 바꿔 용어집 다시 만들기 (추출 결과는 그대로 쓴다)
        const field = body.querySelector<HTMLInputElement>('[name=field]')?.value.trim() ?? '';
        info = { ...info!, status: 'glossary', live: { stage: 'glossary', stageStartedAt: Date.now(), sentDone: 0, sentTotal: 0, currentPage: 0, etaMs: null } };
        updateButton();
        renderDialog();
        info = await api.prepareTranslation(doc.id, [], { excludeRefs: true, field, regenerate: true });
        updateButton();
        renderDialog();
      } else if (act === 'upgrade') {
        // 새 방식으로 다시 추출 → 예전 번역 다시 쓰기 → 남은 문장만 번역
        extracting = { page: 0, total: viewer.pdf!.numPages, startedAt: Date.now() };
        let pages;
        try {
          pages = await extractForTranslation(viewer.pdf!, { excludeRefs: info?.excludeRefs ?? true }, (page, total) => {
            extracting = { ...extracting!, page, total };
            updateButton();
            if (dlg.open) body.innerHTML = `<p>본문을 다시 분석하는 중입니다.</p>${progressHtml(info!)}`;
          });
        } finally {
          extracting = null;
        }
        info = await api.upgradeTranslation(doc.id, pages);
        await api.focusTranslation(doc.id, viewer.currentPage());
        await api.startTranslation(doc.id, info.glossary, info.field);
        await refresh();
        dlg.close();
        await loadTranslation(doc.id);
      } else if (act === 'cancel') {
        await api.cancelTranslation(doc.id);
      } else if (act === 'delete') {
        if (!(await appConfirm('번역 기록과 번역본 PDF를 지울까요? 번역본 쪽 하이라이트·메모도 지워집니다. (원문 쪽은 남습니다)', { ok: '지우기', danger: true }))) return;
        await api.deleteTranslation(doc.id);
        await unload();
        await refresh();
        bus.emit('annotations:changed', { docId: doc.id });
      }
    });

    api.onTranslationEvent(async (i) => {
      if (ctx.currentDoc()?.id !== i.docId) return;
      const was = info?.status;
      info = i;
      updateButton();
      if (dlg.open) renderDialog();
      refreshPendingMarks();
      // 쪽 하나가 끝날 때마다(또는 완료 시) 번역본을 다시 불러와 그 쪽을 바로 보여 준다
      if ((i.donePages !== shownDone && i.donePages > 0) || (i.status === 'done' && was !== 'done')) {
        shownDone = i.donePages;
        await loadTranslation(i.docId);
      }
    });

    // 번역 중에는 지금 보고 있는 쪽을 알려 그 쪽부터 번역하게 한다
    let focusTimer: ReturnType<typeof setTimeout> | null = null;
    const reportFocus = () => {
      const doc = ctx.currentDoc();
      if (!doc || info?.status !== 'translating') return;
      if (focusTimer) clearTimeout(focusTimer);
      focusTimer = setTimeout(() => void api.focusTranslation(doc.id, viewer.currentPage()), 400);
    };
    viewer.container.addEventListener('scroll', reportFocus);
    koViewer.container.addEventListener('scroll', reportFocus);

    btn.addEventListener('click', () => void open());
    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'translate') void open();
    });

    bus.on('document:opened', async ({ doc }) => {
      if (loadedFor && loadedFor !== doc.id) await unload();
      await refresh();
      shownDone = info?.donePages ?? -1;
      if (info && (info.status === 'done' || info.donePages > 0 || info.status === 'translating')) await loadTranslation(doc.id);
    });
    bus.on('document:closed', () => {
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
