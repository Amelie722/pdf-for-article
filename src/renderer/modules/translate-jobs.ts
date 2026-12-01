// 번역 작업 (화면): main이 맡긴 본문 분석을 하고, 위쪽의 작업 표시와 번역 작업 목록(순서 바꾸기·멈추기·다시 시도)을 보여 준다.
// 무엇을 할지는 모두 main의 번역 줄(translation-queue.ts)이 정한다. 여기서는 어느 논문을 보고 있는지와 상관없이 문서 ID로만 다룬다.
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { holdText, type TranslationJobs } from '../../shared/translation';
import { openPdfCopy, reasonOf } from '../pdf-copy';
import { extractForTranslation } from '../translate-extract';
import { appConfirm, escapeHtml, showSheet, toast } from '../ui';
import type { RendererContext, RendererModule } from './types';

export const translateJobsModule: RendererModule = {
  id: 'translate-jobs',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;

    // ---- 본문 분석: 화면의 PDF가 아니라 따로 연 사본으로 한다 ----
    api.onAnalyzeRequest(async ({ id, docId, excludeRefs }) => {
      let pdf: PDFDocumentProxy | null = null;
      try {
        pdf = await openPdfCopy(api, docId);
        const pages = await extractForTranslation(pdf, { excludeRefs }, (page, total) => void api.reportAnalysis({ id, type: 'progress', page, total }));
        await api.reportAnalysis({ id, type: 'done', pages });
      } catch (err) {
        console.warn('[translate-jobs] 분석 실패', docId, err);
        await api.reportAnalysis({ id, type: 'error', error: reasonOf(err) });
      } finally {
        void pdf?.destroy();
      }
    });

    // ---- 작업 표시와 목록 ----
    const chip = document.getElementById('btn-jobs') as HTMLButtonElement;
    const dlg = document.getElementById('jobs-dialog') as HTMLDialogElement;
    const noteEl = dlg.querySelector<HTMLElement>('.jobs-note')!;
    const listEl = dlg.querySelector<HTMLElement>('.jobs-list')!;
    let state: TranslationJobs = { jobs: [], hold: null };

    const render = () => {
      const { jobs, hold } = state;
      chip.hidden = !jobs.length;
      chip.classList.toggle('warn', !!hold);
      const run = jobs.find((j) => j.running);
      chip.textContent = hold
        ? `번역 기다리는 중 (${jobs.length})`
        : run
          ? `번역 ${run.percent == null ? '준비' : `${run.percent}%`}${jobs.length > 1 ? ` · 대기 ${jobs.length - 1}` : ''}`
          : `번역 대기 (${jobs.length})`;
      noteEl.classList.toggle('warn', !!hold);
      noteEl.innerHTML = hold
        ? `<span>${escapeHtml(holdText(hold))}</span><button type="button" data-job="retry" class="primary">지금 다시 시도</button>`
        : jobs.length
          ? '<span>한 편씩 차례로 번역해요. 다른 논문을 보거나 이 창을 닫아도 계속돼요.</span>'
          : '<span>진행 중이거나 기다리는 번역이 없어요.</span>';
      const waiting = jobs.filter((j) => !j.running);
      listEl.innerHTML = jobs
        .map((j) => {
          const at = waiting.indexOf(j);
          const b = (act: string, label: string, title: string, off = false) =>
            `<button type="button" data-job="${act}" data-doc="${j.docId}" title="${title}"${off ? ' disabled' : ''}>${label}</button>`;
          return `<li class="${j.running ? 'now' : ''}">
            <div class="job-main"><b>${escapeHtml(j.title)}</b><small>${escapeHtml(j.text)}</small>
              ${j.running ? `<div class="tr-progress${j.percent == null ? ' indeterminate' : ''}"><div${j.percent == null ? '' : ` style="width:${j.percent}%"`}></div></div>` : ''}</div>
            <div class="job-btns">${
              j.running ? b('remove', '멈추기', '번역한 쪽은 저장되고, 나중에 이어서 할 수 있어요') : b('up', '▲', '먼저 번역', at === 0) + b('down', '▼', '나중에 번역', at === waiting.length - 1) + b('remove', '빼기', '기다리는 번역에서 빼기')
            }</div></li>`;
        })
        .join('');
    };
    const set = (s: TranslationJobs) => {
      state = s;
      render();
    };
    const open = () => showSheet(dlg);
    chip.addEventListener('click', open);
    bus.on('translation:jobs', open);
    dlg.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-job]');
      if (!btn || btn.disabled) return;
      btn.disabled = true; // 거듭 누르지 않게. 바뀐 목록이 오면 새로 그린다
      const docId = btn.dataset.doc ?? '';
      try {
        if (btn.dataset.job === 'retry') await api.retryTranslations();
        else if (btn.dataset.job === 'remove') await api.cancelTranslation(docId);
        else await api.moveTranslation(docId, btn.dataset.job === 'up' ? -1 : 1);
        set(await api.translationJobs());
      } catch (err) {
        btn.disabled = false;
        toast({ title: '처리하지 못했어요', text: reasonOf(err), kind: 'warn' });
      }
    });
    api.onTranslationJobs(set);
    void api.translationJobs().then(set);
    // 분석을 맡을 준비가 됐다고 알린다. 지난번에 앱을 꺼서 남은 번역이 있으면 이때부터 이어서 한다
    void api.translationReady().then((resumed) => {
      if (resumed)
        toast({
          title: `번역 ${resumed}편을 이어서 해요`,
          text: '지난번에 앱을 꺼서 멈춘 번역이에요. 번역한 쪽은 다시 하지 않아요.',
          actions: [{ label: '번역 작업 보기', primary: true, run: open }],
          timeout: 15000,
        });
    });

    // ---- 번역 중에 앱을 끄려고 할 때 ----
    let asking = false;
    api.onAskQuit(async () => {
      if (asking) return;
      asking = true;
      const n = state.jobs.length;
      const ok = await appConfirm(
        `번역 중입니다${n > 1 ? ` (기다리는 것까지 ${n}편)` : ''}. 앱을 끄면 멈춥니다.\n번역한 쪽은 저장돼 있고, 앱을 다시 켜면 저절로 이어서 합니다.`,
        { title: '번역이 아직 끝나지 않았어요', ok: '그래도 끄기', danger: true },
      );
      asking = false;
      if (ok) await api.confirmQuit();
    });
  },
};
