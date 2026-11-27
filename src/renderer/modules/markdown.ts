// 문서 → Markdown (화면 쪽): 라이브러리의 모든 문서(논문·일반 문서)를 백그라운드에서 차례로 변환한다.
// - 앱을 켜고 조금 뒤: MD가 없거나 예전 변환기로 만든 문서를 하나씩 (꺼도 다음에 남은 것부터 이어서)
// - 새 문서가 들어오면(열기·끌어다 놓기·다운로드 도착) 곧 그 문서도
// - 서지를 적용하면 그 문서를 바로 다시 만든다 (서지 머리가 바뀌므로)
// - PDF 이름을 바꾸거나 옮기면 MD도 따라간다
// 진행 상황은 라이브러리 머리의 작은 표시(#lib-md-status), 글자 없음·실패는 눌러서 목록으로 본다.
import * as pdfjsLib from 'pdfjs-dist';
import type { MarkdownResult, MarkdownSummary } from '../../shared/markdown';
import { buildMarkdown } from '../md-build';
import { extractLayout } from '../translate-extract';
import { appAlert } from '../ui';
import type { RendererContext, RendererModule } from './types';

/** 앱을 켠 뒤 일괄 변환을 시작하기까지 (처음 화면·열기를 방해하지 않게) */
const START_DELAY_MS = 6000;
/** 논문 사이 쉬는 시간 (화면이 계속 부드럽게) */
const PAUSE_MS = 250;

export const markdownModule: RendererModule = {
  id: 'markdown',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    const statusEl = document.getElementById('lib-md-status') as HTMLButtonElement;
    /** 이번에 켠 동안 시도한 논문 (실패한 것을 계속 다시 하지 않게) */
    const tried = new Set<string>();
    const queue: string[] = [];
    let running = false;
    let progress = { done: 0, total: 0 };
    let summary: MarkdownSummary | null = null;

    const renderStatus = () => {
      if (running) {
        statusEl.hidden = false;
        statusEl.classList.remove('warn');
        statusEl.textContent = `MD 만드는 중 ${progress.done}/${progress.total}`;
        statusEl.title = '문서를 비교용 글 파일(MD)로 만드는 중입니다. 계속 쓰셔도 됩니다.';
        return;
      }
      const bad = (summary?.notext.length ?? 0) + (summary?.errors.length ?? 0);
      statusEl.hidden = !bad;
      statusEl.classList.toggle('warn', !!bad);
      statusEl.textContent = bad ? `MD: ${[summary!.notext.length && `글자 없음 ${summary!.notext.length}`, summary!.errors.length && `실패 ${summary!.errors.length}`].filter(Boolean).join(' · ')}` : '';
      statusEl.title = '눌러서 MD를 만들지 못한 문서 보기';
    };
    statusEl.addEventListener('click', () => {
      if (!summary || running) return;
      const lines = [
        `MD 파일: ${summary.done}/${summary.total}개 만듦`,
        ...(summary.notext.length ? ['', '글자가 없는 PDF (스캔 등, 글자 인식이 필요):', ...summary.notext.map((x) => `· ${x.title}`)] : []),
        ...(summary.errors.length ? ['', '실패:', ...summary.errors.map((x) => `· ${x.title} — ${x.error}`)] : []),
      ];
      void appAlert(lines.join('\n'), 'MD 파일');
    });

    /** 문서 하나 변환. 실패해도 예외를 밖으로 내지 않는다 (가져오기·화면은 그대로) */
    const convert = async (docId: string): Promise<void> => {
      let res: MarkdownResult;
      try {
        const src = await api.markdownSource(docId);
        const pdf = await pdfjsLib.getDocument({ data: src.data, cMapUrl: './cmaps/', cMapPacked: true, standardFontDataUrl: './standard_fonts/' }).promise;
        try {
          const pages = await extractLayout(pdf);
          const built = buildMarkdown(pages, src.meta);
          res = { status: built.status, md: built.md, pages: pages.length };
        } finally {
          void pdf.destroy();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err);
        console.warn('[markdown] 변환 실패', docId, err);
        res = { status: 'error', pages: 0, error: msg };
      }
      await api.saveMarkdown(docId, res).catch((err) => console.warn('[markdown] 저장 실패', err));
    };

    const run = async () => {
      if (running) return;
      running = true;
      try {
        while (queue.length) {
          const id = queue.shift()!;
          renderStatus();
          await convert(id);
          progress.done++;
          await new Promise((r) => setTimeout(r, PAUSE_MS));
        }
      } finally {
        running = false;
        summary = await api.markdownSummary().catch(() => null);
        renderStatus();
        bus.emit('library:changed', undefined);
      }
    };

    const enqueue = (ids: string[], front = false) => {
      const fresh = ids.filter((id) => !queue.includes(id));
      if (!fresh.length) return;
      if (front) queue.unshift(...fresh);
      else queue.push(...fresh);
      progress.total += fresh.length;
      void run();
    };

    /** MD가 없거나 오래된 문서를 모두 줄 세운다 (이번에 켠 동안 이미 시도한 것은 빼고) */
    const kick = async () => {
      const pending = (await api.markdownPending().catch(() => [] as string[])).filter((id) => !tried.has(id));
      pending.forEach((id) => tried.add(id));
      if (!running) progress = { done: 0, total: 0 };
      enqueue(pending);
      if (!pending.length && !running) {
        summary = await api.markdownSummary().catch(() => null);
        renderStatus();
      }
    };

    setTimeout(() => void kick(), START_DELAY_MS);
    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'markdown-run') void kick();
    });
    // 새 문서가 들어오면(열기·끌어다 놓기·다운로드 도착 → 라이브러리가 바뀜) 조금 뒤 MD가 없는 문서를 다시 찾는다
    let kickTimer: ReturnType<typeof setTimeout> | undefined;
    const kickSoon = () => {
      clearTimeout(kickTimer);
      kickTimer = setTimeout(() => void kick(), 3000);
    };
    bus.on('library:changed', () => {
      if (!running) kickSoon();
    });
    bus.on('document:opened', kickSoon);
    api.onDownloadArrived(() => kickSoon());

    // 서지 창에서 적용하면 그 문서를 (다시) 만든다 (논문·일반 문서 표시와 서지가 머리에 들어가므로).
    // 이름 변경·폴더 이동이 끝날 때까지 조금 기다린다.
    const later = new Map<string, ReturnType<typeof setTimeout>>();
    bus.on('paper:changed', ({ docId, paper }) => {
      if (!paper.confirmed) return;
      clearTimeout(later.get(docId));
      later.set(
        docId,
        setTimeout(() => {
          later.delete(docId);
          tried.add(docId);
          if (!running) progress = { done: 0, total: 0 };
          enqueue([docId], true);
        }, 2500),
      );
    });
    // PDF 이름·위치가 바뀌면 MD도 따라간다 (앱 밖에서 옮긴 뒤 다시 연 경우도)
    const follow = (docId: string) => void api.followMarkdown(docId).catch(() => undefined);
    bus.on('document:updated', ({ doc }) => follow(doc.id));
    bus.on('document:opened', ({ doc }) => follow(doc.id));
  },
};
