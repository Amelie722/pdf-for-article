// 문서 → Markdown (화면 쪽). PDF 옆의 MD는 서지 창에서 [적용]한 문서만 만든다 (논문·일반 문서 모두).
// MD를 만드는 때는 셋뿐이다:
// - [적용]하면: 이름 변경·폴더 이동이 끝난 뒤 최종 위치에 (bus 'paper:applied')
// - 앱을 켜고 조금 뒤: 적용한 문서 중 MD가 없거나 예전 변환기로 만든 것 (꺼도 다음에 남은 것부터 이어서)
// - 꼭 필요할 때(여러 논문 질문 직전): 고른 문서만 (bus 'markdown:need'). 적용 전 문서의 MD는 PDF 옆이 아니라 앱 데이터 폴더에 둔다
// 새로 들어온 문서는 MD를 만들지 않고, 번역 여부 표시에 쓰는 언어만 뒤에서 판별해 저장한다(파일은 만들지 않음).
// PDF 이름을 바꾸거나 옮기면 있던 MD도 따라간다.
// 진행 상황은 라이브러리 머리의 작은 표시(#lib-md-status), 글자 없음·실패는 눌러서 목록으로 본다.
import * as pdfjsLib from 'pdfjs-dist';
import { detectLanguage } from '../../shared/language';
import type { MarkdownResult, MarkdownSummary } from '../../shared/markdown';
import { buildMarkdown } from '../md-build';
import { reasonOf } from '../pdf-copy';
import { extractLayout } from '../translate-extract';
import { appAlert } from '../ui';
import type { RendererContext, RendererModule } from './types';

/** 앱을 켠 뒤 일괄 변환을 시작하기까지 (처음 화면·열기를 방해하지 않게) */
const START_DELAY_MS = 6000;
/** 문서 사이 쉬는 시간 (화면이 계속 부드럽게) */
const PAUSE_MS = 250;

interface Job {
  id: string;
  /** md: MD 파일 만들기, lang: 언어만 판별 */
  kind: 'md' | 'lang';
  done: Array<() => void>;
}

export const markdownModule: RendererModule = {
  id: 'markdown',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    const statusEl = document.getElementById('lib-md-status') as HTMLButtonElement;
    /** 이번에 켠 동안 뒤에서 시도한 일 (실패한 것을 계속 다시 하지 않게) */
    const tried = new Set<string>();
    const queue: Job[] = [];
    let running = false;
    let making = false;
    let progress = { done: 0, total: 0 };
    let summary: MarkdownSummary | null = null;

    const renderStatus = () => {
      if (making) {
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
      if (!summary || making) return;
      const lines = [
        `MD 파일: ${summary.done}/${summary.total}개 만듦`,
        ...(summary.waiting ? [`서지 창에서 [적용]하면 만들 문서: ${summary.waiting}개`] : []),
        ...(summary.notext.length ? ['', '글자가 없는 PDF (스캔 등, 글자 인식이 필요):', ...summary.notext.map((x) => `· ${x.title}`)] : []),
        ...(summary.errors.length ? ['', '실패:', ...summary.errors.map((x) => `· ${x.title} — ${x.error}`)] : []),
      ];
      void appAlert(lines.join('\n'), 'MD 파일');
    });

    /** PDF를 읽어 MD 글로 바꾼다 (파일로 쓰지는 않음) */
    const build = async (docId: string): Promise<MarkdownResult> => {
      const src = await api.markdownSource(docId);
      const pdf = await pdfjsLib.getDocument({ data: src.data, cMapUrl: './cmaps/', cMapPacked: true, standardFontDataUrl: './standard_fonts/' }).promise;
      try {
        const pages = await extractLayout(pdf);
        const built = buildMarkdown(pages, src.meta);
        return { status: built.status, md: built.md, pages: pages.length };
      } finally {
        void pdf.destroy();
      }
    };
    /** 일 하나. 실패해도 예외를 밖으로 내지 않는다 (가져오기·화면은 그대로) */
    const work = async (job: Job): Promise<void> => {
      try {
        const res = await build(job.id);
        if (job.kind === 'md') await api.saveMarkdown(job.id, res);
        else await api.saveLanguage(job.id, res.status === 'ok' && res.md ? detectLanguage(res.md) : 'unknown');
      } catch (err) {
        console.warn(`[markdown] ${job.kind} 실패`, job.id, err);
        if (job.kind === 'md') await api.saveMarkdown(job.id, { status: 'error', pages: 0, error: reasonOf(err) }).catch((e) => console.warn('[markdown] 저장 실패', e));
      }
    };

    const run = async () => {
      if (running) return;
      running = true;
      try {
        while (queue.length) {
          const job = queue.shift()!;
          making = job.kind === 'md';
          renderStatus();
          await work(job);
          if (job.kind === 'md') progress.done++;
          job.done.forEach((fn) => fn());
          if (!queue.some((j) => j.kind === 'md')) progress = { done: 0, total: 0 };
          await new Promise((r) => setTimeout(r, PAUSE_MS));
        }
      } finally {
        running = false;
        making = false;
        summary = await api.markdownSummary().catch(() => null);
        renderStatus();
        bus.emit('library:changed', undefined);
      }
    };

    /** 줄 세우기. 기다리는 같은 일이 있으면 하나로 합친다 (이미 하고 있는 일과는 합치지 않는다: 그 뒤에 서지·위치가 바뀌었을 수 있다) */
    const enqueue = (id: string, kind: Job['kind'], opts: { front?: boolean; done?: () => void } = {}) => {
      const at = queue.findIndex((j) => j.id === id && j.kind === kind);
      const job: Job = at >= 0 ? queue.splice(at, 1)[0] : { id, kind, done: [] };
      if (at < 0 && kind === 'md') progress.total++;
      if (opts.done) job.done.push(opts.done);
      if (opts.front) queue.unshift(job);
      else queue.push(job);
      void run();
    };
    const once = (id: string, kind: Job['kind']) => {
      const key = `${kind}|${id}`;
      if (tried.has(key)) return;
      tried.add(key);
      enqueue(id, kind);
    };

    /** 언어를 모르는 문서의 언어 판별 (파일은 만들지 않음) */
    const kickLanguages = async () => {
      for (const id of await api.languagePending().catch(() => [] as string[])) once(id, 'lang');
    };
    /** 적용한 문서 중 MD가 없거나 오래된 것 (이번에 켠 동안 이미 시도한 것은 빼고) */
    const kick = async () => {
      for (const id of await api.markdownPending().catch(() => [] as string[])) once(id, 'md');
      await kickLanguages();
      if (!running) {
        summary = await api.markdownSummary().catch(() => null);
        renderStatus();
      }
    };

    setTimeout(() => void kick(), START_DELAY_MS);
    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'markdown-run') void kick();
    });

    // 새 문서가 들어오면 조금 뒤 언어만 판별한다
    let timer: ReturnType<typeof setTimeout> | undefined;
    const languagesSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void kickLanguages(), 3000);
    };
    bus.on('library:changed', languagesSoon);
    bus.on('document:opened', languagesSoon);

    // 서지 창에서 적용하면 (이름 변경·폴더 이동까지 끝난 뒤) 그 문서를 만든다. 서지가 MD 머리에 들어가므로 있던 것도 다시 만든다
    bus.on('paper:applied', ({ docId }) => {
      tried.add(`md|${docId}`);
      enqueue(docId, 'md', { front: true });
    });

    // 꼭 필요할 때: 고른 문서 중 MD가 없는 것만 먼저 만들고 알려 준다
    bus.on('markdown:need', ({ docIds, progress: report, done }) => {
      void (async () => {
        const ids = await api.markdownPending(docIds).catch(() => [] as string[]);
        let left = ids.length;
        report(0, ids.length);
        if (!left) return done();
        for (const id of [...ids].reverse())
          enqueue(id, 'md', {
            front: true,
            done: () => {
              left--;
              report(ids.length - left, ids.length);
              if (!left) done();
            },
          });
      })();
    });

    // PDF 이름·위치가 바뀌면 MD도 따라간다 (앱 밖에서 옮긴 뒤 다시 연 경우도)
    const follow = (docId: string) => void api.followMarkdown(docId).catch(() => undefined);
    bus.on('document:updated', ({ doc }) => follow(doc.id));
    bus.on('document:opened', ({ doc }) => follow(doc.id));
  },
};
