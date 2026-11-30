// 여러 논문에 같은 질문 (화면): 행 = 논문, 열 = 질문인 표.
// - 라이브러리에서 고른 논문(또는 컬렉션 전체)으로 새 표를 만들고, 질문(열)을 더할 때마다 논문마다 따로 묻는다
// - 묻기 전에 예상 시간·사용량을 보여 주고 확인을 받는다. 진행 n/전체, 멈추기, 실패한 칸만 다시
// - 근거 쪽(p.N)을 누르면 그 논문의 그 쪽을 열고 근거 원문을 강조한다 (단일 논문 질문의 근거 표시 재사용)
// - 표는 저장되어 나중에 다시 연다. 마크다운 복사·CSV 저장
import type { CompareCell, CompareDetail, CompareEvent } from '../../shared/compare';
import { appAlert, appConfirm, askText, escapeHtml, toast } from '../ui';
import type { RendererContext, RendererModule } from './types';

const fmtTime = (s: number) => (s < 60 ? `${Math.max(5, Math.round(s / 5) * 5)}초` : `${Math.round(s / 60)}분`);
const fmtTokens = (n: number) => (n >= 10000 ? `${(n / 10000).toFixed(1)}만` : n.toLocaleString('ko-KR'));

export const compareModule: RendererModule = {
  id: 'compare',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    const panel = document.getElementById('compare')!;
    const titleEl = panel.querySelector<HTMLElement>('.cmp-title')!;
    const sessionEl = panel.querySelector<HTMLSelectElement>('[name=session]')!;
    const statusEl = panel.querySelector<HTMLElement>('.cmp-status')!;
    const docsEl = panel.querySelector<HTMLElement>('.cmp-docs')!;
    const qEl = panel.querySelector<HTMLInputElement>('[name=q]')!;
    const table = panel.querySelector<HTMLTableElement>('.cmp-table')!;
    const btn = (a: string) => panel.querySelector<HTMLButtonElement>(`[data-act=${a}]`)!;

    let detail: CompareDetail | null = null;
    let running = false;
    /** 질문 전에 글 파일(MD)을 만드는 중 */
    let preparing = false;
    let progress = { done: 0, total: 0 };

    const cellOf = (questionId: string, docId: string) => detail?.cells.find((c) => c.questionId === questionId && c.docId === docId);

    const cellHtml = (c: CompareCell | undefined, qid: string, docId: string) => {
      if (!c) return '<span class="cmp-wait">—</span>';
      const retry = `<button type="button" class="link-btn" data-retry="${qid}|${docId}">다시</button>`;
      if (c.status === 'pending') return '<span class="cmp-wait">기다리는 중</span>';
      if (c.status === 'running') return '<span class="cmp-run">묻는 중…</span>';
      if (c.status === 'error') return `<span class="cmp-err">실패: ${escapeHtml(c.error)}</span> ${retry}`;
      if (c.status === 'skipped') return `<span class="cmp-wait">${escapeHtml(c.error)}</span> ${retry}`;
      const pages = c.pages
        .map((p, i) => `<a href="#" class="page-link" data-doc="${docId}" data-page="${p}" data-quote="${i === 0 ? escapeHtml(c.quote) : ''}" title="${escapeHtml(c.quote || '이 쪽 열기')}">p.${p}</a>`)
        .join(' ');
      return `<div class="cmp-ans${c.found ? '' : ' none'}">${escapeHtml(c.answer)}</div>${pages ? `<div class="cmp-src">${pages}${c.verify ? ' <span class="mini-tag warn" title="자동으로 칸을 나눈 표에서 나온 수치일 수 있습니다. 원문 표를 확인하세요">⚠ 원문 확인</span>' : ''}</div>` : ''}`;
    };

    const render = () => {
      if (!detail) return;
      const { session, docs, questions } = detail;
      titleEl.textContent = session.title;
      statusEl.textContent = running ? `묻는 중 ${progress.done}/${progress.total}` : `논문 ${docs.length}편 · 질문 ${questions.length}개`;
      btn('cancel').hidden = !running;
      btn('ask').disabled = running || preparing;
      btn('rest').disabled = running || preparing;
      const missing = (d: (typeof docs)[number]) => (d.md === 'notext' ? ' (글자 없음)' : d.md === 'error' ? ' (글로 바꾸지 못함)' : '');
      docsEl.innerHTML =
        `<span class="cmp-docs-label">고른 논문 ${docs.length}편</span>` +
        docs.map((d) => `<span class="cmp-doc${missing(d) ? ' warn' : ''}" title="${escapeHtml(d.title)}">${escapeHtml(d.title.slice(0, 40))}${escapeHtml(missing(d))}<button type="button" data-drop="${d.docId}" title="이 논문 빼기" aria-label="빼기">×</button></span>`).join('');
      if (!questions.length) {
        table.innerHTML = `<tbody><tr><td class="empty">위에 질문을 쓰고 [질문 추가하고 묻기]를 누르세요. 논문마다 따로 물어 한 줄씩 답을 채웁니다.<br>예: "연구 대상과 표본 수는?", "사용한 측정 도구는?", "주요 결과는?"</td></tr></tbody>`;
        return;
      }
      table.innerHTML =
        `<thead><tr><th class="cmp-paper">논문</th>${questions
          .map((q) => `<th>${escapeHtml(q.question)} <button type="button" class="link-btn" data-drop-q="${q.id}" title="이 질문(열) 지우기">×</button></th>`)
          .join('')}</tr></thead>` +
        `<tbody>${docs
          .map(
            (d) =>
              `<tr><th class="cmp-paper"><b>${escapeHtml(d.title)}</b>${d.byline ? `<small>${escapeHtml(d.byline)}</small>` : ''}</th>${questions
                .map((q) => `<td data-cell="${q.id}|${d.docId}">${cellHtml(cellOf(q.id, d.docId), q.id, d.docId)}</td>`)
                .join('')}</tr>`,
          )
          .join('')}</tbody>`;
    };

    const fillSessions = async () => {
      const list = await api.compareList();
      sessionEl.innerHTML = list.map((s) => `<option value="${s.id}">${escapeHtml(s.title)} (${new Date(s.updatedAt).toLocaleDateString('ko-KR')})</option>`).join('');
      if (detail) sessionEl.value = detail.session.id;
      sessionEl.hidden = list.length < 2;
    };

    const load = async (sessionId: string) => {
      detail = await api.compareGet(sessionId);
      panel.dataset.session = sessionId;
      render();
      void fillSessions();
    };

    const wrap = panel.querySelector<HTMLElement>('.cmp-table-wrap')!;
    const open = async (e: { docIds?: string[]; title?: string; sessionId?: string; scrollTop?: number; scrollLeft?: number; cell?: string }) => {
      if (e.sessionId) {
        // 뒤로 가기로 돌아옴: 그 표, 그 스크롤, 근거를 눌렀던 칸 표시
        await load(e.sessionId);
        panel.hidden = false;
        wrap.scrollTop = e.scrollTop ?? 0;
        wrap.scrollLeft = e.scrollLeft ?? 0;
        if (e.cell) {
          const [q, d] = e.cell.split('|');
          const td = panel.querySelector<HTMLElement>(`td[data-cell="${q}|${d}"]`);
          td?.classList.add('flash');
          setTimeout(() => td?.classList.remove('flash'), 1600);
        }
        return;
      }
      if (e.docIds?.length) {
        const s = await api.compareCreate(e.docIds, e.title ?? `논문 ${e.docIds.length}편 비교 (${new Date().toLocaleDateString('ko-KR')})`);
        await load(s.id);
      } else {
        const list = await api.compareList();
        if (!list.length) return void appAlert('라이브러리에서 논문을 고른 뒤 [💬 여러 논문 질문]을 누르세요. 컬렉션 안에서 아무것도 고르지 않으면 컬렉션 전체가 대상입니다.', '여러 논문 질문');
        await load(list[0].id);
      }
      panel.hidden = false;
      qEl.focus();
    };
    bus.on('compare:open', (e) => void open(e));

    /** 물어볼 논문 중 MD가 아직 없는 것만 먼저 만든다 (서지를 적용하지 않은 문서는 여기서 처음 만든다) */
    const ensureMarkdown = async (id: string, docIds: string[]) => {
      if (!docIds.length) return;
      preparing = true;
      render();
      await new Promise<void>((done) =>
        bus.emit('markdown:need', {
          docIds,
          progress: (n, total) => {
            if (detail?.session.id === id) statusEl.textContent = `글로 바꾸는 중 ${n}/${total} (다 되면 물어요)`;
          },
          done,
        }),
      );
      const fresh = await api.compareGet(id);
      preparing = false;
      if (detail?.session.id === id) detail = fresh;
      render();
    };

    /** 예상을 보여 주고 확인을 받은 뒤 묻는다 */
    const runCells = async (cells?: Array<{ questionId: string; docId: string }>, confirm = true) => {
      if (!detail || running || preparing) return;
      const { id } = detail.session;
      const lacking = detail.docs.filter((d) => (d.md === 'missing' || d.md === 'error') && (!cells || cells.some((c) => c.docId === d.docId)));
      await ensureMarkdown(id, lacking.map((d) => d.docId));
      const est = await api.compareEstimate(id, cells);
      // 기다리는 사이에 다른 표로 바꿨으면 묻지 않는다
      if (detail?.session.id !== id) return;
      if (!est.calls) {
        render();
        if (est.missing.length) void appAlert(est.missing.map((m) => `· ${m.title} — ${m.reason}`).join('\n'), '물을 수 있는 논문이 없어요');
        return;
      }
      if (confirm) {
        const msg =
          `${est.calls}칸을 묻습니다 (논문마다 따로).\n` +
          `예상: 약 ${fmtTime(est.seconds)}, 보내는 글 약 ${fmtTokens(est.tokens)} 토큰 (${est.model}, 내 Claude 사용량이 듭니다)\n` +
          (est.missing.length ? `\n빠지는 논문:\n${est.missing.map((m) => `· ${m.title} — ${m.reason}`).join('\n')}\n` : '') +
          `\n묻는 동안 다른 일을 해도 되고, 언제든 [멈추기]로 멈출 수 있습니다.`;
        if (!(await appConfirm(msg, { title: '여러 논문에 묻기', ok: '묻기' }))) return;
      }
      if (detail?.session.id !== id) return;
      running = true;
      progress = { done: 0, total: est.calls };
      render();
      await api.compareRun(id, cells);
    };

    api.onCompareEvent((e: CompareEvent) => {
      if (!detail || e.sessionId !== detail.session.id) return;
      running = e.running;
      progress = { done: e.done, total: e.total };
      if (e.cell) {
        const i = detail.cells.findIndex((c) => c.questionId === e.cell!.questionId && c.docId === e.cell!.docId);
        if (i >= 0) detail.cells[i] = e.cell;
        else detail.cells.push(e.cell);
      }
      if (!e.running) {
        void api.compareGet(detail.session.id).then((d) => {
          detail = d;
          render();
          const failed = d.cells.filter((c) => c.status === 'error').length;
          if (!panel.hidden) toast({ title: `다 물었어요 (${e.done}/${e.total})`, text: failed ? `실패 ${failed}칸 — 칸의 [다시]로 다시 물을 수 있어요` : undefined, kind: failed ? 'warn' : 'ok' });
        });
      }
      render();
    });

    // ---- 조작 ----
    const ask = async () => {
      const q = qEl.value.trim();
      if (!detail || !q) return void qEl.focus();
      const added = await api.compareAddQuestion(detail.session.id, q);
      qEl.value = '';
      detail = await api.compareGet(detail.session.id);
      render();
      await runCells(detail.docs.map((d) => ({ questionId: added.id, docId: d.docId })));
    };
    btn('ask').addEventListener('click', () => void ask());
    qEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        void ask();
      }
    });
    btn('rest').addEventListener('click', () => void runCells());
    btn('cancel').addEventListener('click', () => detail && void api.compareCancel(detail.session.id));
    btn('close').addEventListener('click', () => (panel.hidden = true));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !panel.hidden && !document.querySelector('dialog[open]')) panel.hidden = true;
    });
    sessionEl.addEventListener('change', () => void load(sessionEl.value));
    titleEl.addEventListener('click', async () => {
      if (!detail) return;
      const t = await askText({ title: '질문 표 이름', initial: detail.session.title });
      if (!t) return;
      await api.compareRename(detail.session.id, t);
      await load(detail.session.id);
    });
    btn('delete').addEventListener('click', async () => {
      if (!detail || running) return;
      if (!(await appConfirm(`"${detail.session.title}" 질문 표를 지울까요? (논문·메모는 그대로)`, { ok: '지우기', danger: true }))) return;
      await api.compareDelete(detail.session.id);
      detail = null;
      const list = await api.compareList();
      if (list.length) await load(list[0].id);
      else panel.hidden = true;
    });

    const markdownTable = () => {
      if (!detail) return '';
      const { docs, questions } = detail;
      const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
      const head = `| 논문 | ${questions.map((q) => esc(q.question)).join(' | ')} |\n|${' --- |'.repeat(questions.length + 1)}`;
      const rows = docs.map((d) => {
        const cols = questions.map((q) => {
          const c = cellOf(q.id, d.docId);
          return c?.status === 'done' ? esc(`${c.answer}${c.pages.length ? ` (p.${c.pages.join(', ')})` : ''}${c.verify ? ' ⚠원문 확인' : ''}`) : '';
        });
        return `| ${esc(d.title)}${d.byline ? ` — ${esc(d.byline)}` : ''} | ${cols.join(' | ')} |`;
      });
      return [head, ...rows].join('\n');
    };
    btn('copy').addEventListener('click', async () => {
      await navigator.clipboard.writeText(markdownTable());
      toast({ title: '표를 Markdown으로 복사했어요', kind: 'ok', timeout: 3000 });
    });
    btn('csv').addEventListener('click', async () => {
      if (!detail) return;
      const p = await api.compareExportCsv(detail.session.id);
      if (p) toast({ title: 'CSV로 저장했어요', text: p, kind: 'ok' });
    });

    panel.addEventListener('click', async (e) => {
      const t = e.target as HTMLElement;
      const drop = t.closest<HTMLElement>('[data-drop]')?.dataset.drop;
      if (drop && detail && !running) {
        await api.compareSetDocs(detail.session.id, detail.session.docIds.filter((id) => id !== drop));
        return void load(detail.session.id);
      }
      const dropQ = t.closest<HTMLElement>('[data-drop-q]')?.dataset.dropQ;
      if (dropQ && detail && !running) {
        if (!(await appConfirm('이 질문(열)과 답을 지울까요?', { ok: '지우기', danger: true }))) return;
        await api.compareRemoveQuestion(dropQ);
        return void load(detail.session.id);
      }
      const retry = t.closest<HTMLElement>('[data-retry]')?.dataset.retry;
      if (retry) {
        const [questionId, docId] = retry.split('|');
        return void runCells([{ questionId, docId }], false);
      }
      const link = t.closest<HTMLElement>('.page-link[data-doc]');
      if (link && detail) {
        e.preventDefault();
        const doc = detail.docs.find((d) => d.docId === link.dataset.doc);
        if (!doc) return;
        const page = Number(link.dataset.page);
        const quote = link.dataset.quote ?? '';
        // 뒤로 가기로 이 표의 이 칸으로 돌아오게
        panel.dataset.cell = link.closest<HTMLElement>('td[data-cell]')?.dataset.cell ?? '';
        bus.emit('nav:record', undefined);
        try {
          await ctx.openPath(doc.path);
        } catch {
          return void appAlert(doc.path, '논문 파일을 찾을 수 없습니다');
        }
        panel.hidden = true;
        // 근거 원문을 그 쪽에서 찾아 강조한다 (못 찾으면 그 쪽만 보여 줌)
        setTimeout(() => {
          if (quote.length >= 6) bus.emit('cite:show', { id: 1, page, quote, ko: '', lang: '' });
          else ctx.viewer.scrollTo(page);
        }, 150);
      }
    });
  },
};
