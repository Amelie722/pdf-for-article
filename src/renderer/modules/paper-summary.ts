// 서지 창 오른쪽: 논문 요약, 내 연구 메모, AI 제안.
// - 칸은 쓰는 즉시 저장한다 ([적용]과 상관없음). 창을 어떻게 닫아도 쓴 글이 남게 하려는 것
// - 요약은 오래 걸리므로 그사이 다른 문서로 바뀔 수 있다: 결과는 문서별로 저장되고, 화면은 아직 그 문서일 때만 바꾼다
// - AI 제안은 [메모에 넣기]를 눌러야 메모 끝에 붙는다
import type { DocumentRecord, PaperSummary, SummaryField } from '../../shared/types';
import { openPdfCopy, reasonOf } from '../pdf-copy';
import { fullText } from '../pdftext';
import { joinItems, splitKeywords, splitSteps } from '../summary-text';
import { toast } from '../ui';
import type { RendererContext } from './types';

const INPUTS: Array<{ key: SummaryField; name: string }> = [
  { key: 'background', name: 'sumBackground' },
  { key: 'theory', name: 'sumTheory' },
  { key: 'method', name: 'sumMethod' },
  { key: 'procedure', name: 'sumProcedure' },
  { key: 'surprise', name: 'sumSurprise' },
];

export interface SummaryPane {
  /** 이 문서의 요약·메모를 채운다 */
  fill(doc: DocumentRecord, summary: PaperSummary, myResearch: string): void;
  /** 요약을 만든다 (이미 만드는 중이면 그대로 둔다) */
  generate(doc: DocumentRecord): Promise<void>;
}

/** dlgDoc: 서지 창이 지금 어느 문서의 것인지 */
export function setupSummaryPane(ctx: RendererContext, dlg: HTMLDialogElement, dlgDoc: () => DocumentRecord | null): SummaryPane {
  const { api, bus, viewer } = ctx;
  const area = (name: string) => dlg.querySelector<HTMLTextAreaElement>(`textarea[name=${name}]`)!;
  const box = dlg.querySelector<HTMLElement>('.pd-sum')!;
  const status = dlg.querySelector<HTMLElement>('.pd-sum-status')!;
  const button = dlg.querySelector<HTMLButtonElement>('[data-act=summarize]')!;
  const memo = area('sumMemo');
  const memoStatus = dlg.querySelector<HTMLElement>('.pd-memo-status')!;
  const memoHint = memoStatus.textContent!;
  const aiBox = dlg.querySelector<HTMLElement>('.pd-ai')!;
  const aiNote = dlg.querySelector<HTMLElement>('.pd-ai-note')!;
  /** 지금 요약을 만들고 있는 문서 */
  const running = new Set<string>();
  let shown: PaperSummary | null = null;
  let research = '';

  const isShown = (docId: string) => dlgDoc()?.id === docId && shown?.docId === docId;
  const toText = (s: PaperSummary, key: SummaryField) => (key === 'procedure' ? joinItems(s.procedure, ' → ') : key === 'theory' || key === 'method' ? joinItems(s[key], ', ') : s[key]);
  const fromText = (key: SummaryField, text: string) => (key === 'procedure' ? splitSteps(text) : key === 'theory' || key === 'method' ? splitKeywords(text) : text);

  const renderStatus = () => {
    const busy = !!shown && running.has(shown.docId);
    box.classList.toggle('busy', busy);
    button.disabled = busy;
    button.textContent = shown?.status === 'ok' ? '다시 만들기' : '요약 만들기';
    status.classList.toggle('err', !busy && !!shown?.error);
    status.textContent = busy ? 'Claude가 본문을 읽는 중…' : shown?.error ? shown.error : shown?.edited.length ? '직접 고친 칸은 다시 만들어도 그대로예요' : '';
    status.title = status.textContent;
  };

  const renderAi = () => {
    const texts = { significance: shown?.significance ?? '', connection: research ? (shown?.connection ?? '') : '' };
    for (const item of aiBox.querySelectorAll<HTMLElement>('[data-ai]')) {
      const text = texts[item.dataset.ai as keyof typeof texts];
      item.hidden = !text;
      const p = item.querySelector('p')!;
      p.textContent = text;
      p.title = '누르면 모두 보거나 줄여요'; // 길면 두 줄로 줄여 보인다
      const add = item.querySelector<HTMLButtonElement>('[data-act=memo-add]')!;
      const added = !!text && memo.value.includes(text);
      add.disabled = added;
      add.textContent = added ? '메모에 있음' : '메모에 넣기';
    }
    const made = shown?.status === 'ok';
    aiNote.textContent = !made
      ? ''
      : !research
        ? '설정의 "내 연구 주제"를 적으면 내 연구에 쓸 수 있는 지점도 제안해요.'
        : !texts.connection
          ? '[다시 만들기]를 누르면 내 연구에 쓸 수 있는 지점도 제안해요.'
          : '';
    aiNote.hidden = !aiNote.textContent;
    aiBox.hidden = !made;
  };

  const renderPages = () => {
    for (const span of dlg.querySelectorAll<HTMLElement>('[data-pg]')) {
      const pages = shown?.pages[span.dataset.pg as SummaryField] ?? [];
      span.replaceChildren(
        ...pages.map((n) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.dataset.page = String(n);
          b.textContent = `p.${n}`;
          b.title = `근거: ${n}쪽으로 가기`;
          return b;
        }),
      );
    }
  };

  const render = (s: PaperSummary, keepFocused: boolean) => {
    shown = s;
    for (const { key, name } of INPUTS) {
      const el = area(name);
      // 쓰고 있는 칸은 건드리지 않는다 (커서가 튀거나 방금 쓴 글자가 사라지지 않게)
      if (keepFocused && document.activeElement === el && s.edited.includes(key)) continue;
      el.value = toText(s, key);
      el.title = el.value;
    }
    renderPages();
    renderStatus();
    renderAi();
  };

  const saveFailed = (err: unknown) => {
    console.error('[summary] 저장 실패', err);
    toast({ title: '요약·메모를 저장하지 못했어요', text: reasonOf(err), kind: 'warn', timeout: 9000 });
  };

  const saveMemo = async (docId: string) => {
    renderAi();
    try {
      await api.saveSummary(docId, { memo: memo.value });
      if (isShown(docId)) memoStatus.textContent = '저장했어요';
    } catch (err) {
      saveFailed(err);
    }
  };

  dlg.addEventListener('input', (e) => {
    const el = e.target as HTMLTextAreaElement;
    const docId = shown?.docId;
    if (!docId || !isShown(docId)) return;
    if (el === memo) return void saveMemo(docId);
    const field = INPUTS.find((x) => x.name === el.name);
    if (!field) return;
    el.title = el.value;
    api
      .saveSummary(docId, { [field.key]: fromText(field.key, el.value) })
      .then((s) => {
        if (!isShown(docId)) return;
        shown = { ...shown!, edited: s.edited };
        renderStatus();
      })
      .catch(saveFailed);
  });

  aiBox.addEventListener('click', (e) => {
    if (e.target instanceof HTMLParagraphElement) return void e.target.closest('.pd-ai-item')?.classList.toggle('open');
    const item = (e.target as HTMLElement).closest('[data-act=memo-add]')?.closest<HTMLElement>('[data-ai]');
    const docId = shown?.docId;
    const text = item?.querySelector('p')?.textContent;
    if (!text || !docId || !isShown(docId)) return;
    memo.value = memo.value.trim() ? `${memo.value.trimEnd()}\n\n${text}` : text;
    memo.scrollTop = memo.scrollHeight;
    void saveMemo(docId);
  });

  box.addEventListener('click', (e) => {
    const page = Number((e.target as HTMLElement).closest<HTMLElement>('[data-page]')?.dataset.page);
    // 창은 그 문서 옆에 떠 있다. 문서를 바꾸는 중이거나 없는 쪽이면 움직이지 않는다
    if (!page || !shown || ctx.currentDoc()?.id !== shown.docId || page > (viewer.pdf?.numPages ?? 0)) return;
    bus.emit('nav:record', undefined);
    viewer.scrollTo(page);
  });

  const readText = async (docId: string): Promise<string> => {
    const pdf = await openPdfCopy(api, docId);
    try {
      return (await fullText(pdf)).text;
    } finally {
      void pdf.destroy();
    }
  };

  const generate = async (doc: DocumentRecord) => {
    if (running.has(doc.id)) return;
    running.add(doc.id);
    if (isShown(doc.id)) renderStatus();
    let made: PaperSummary | null = null;
    let failure = '';
    try {
      made = await api.generateSummary(doc.id, await readText(doc.id));
      failure = made.error;
    } catch (err) {
      console.error('[summary] 요약 실패', err);
      failure = reasonOf(err);
    }
    running.delete(doc.id);
    if (isShown(doc.id)) return render(made ?? { ...shown!, error: failure }, true);
    // 창을 닫았거나 다른 논문을 보고 있으면, 실패만 파일 이름과 함께 알린다
    if (failure) toast({ title: '논문 요약을 만들지 못했어요', text: `${doc.fileName}: ${failure}`, kind: 'warn', timeout: 9000 });
  };

  button.addEventListener('click', () => {
    const doc = dlgDoc();
    if (doc) void generate(doc);
  });

  return {
    fill: (_doc, summary, myResearch) => {
      research = myResearch.trim();
      aiBox.querySelectorAll('.pd-ai-item').forEach((i) => i.classList.remove('open'));
      memo.value = summary.memo;
      memoStatus.textContent = memoHint;
      render(summary, false);
    },
    generate,
  };
}
