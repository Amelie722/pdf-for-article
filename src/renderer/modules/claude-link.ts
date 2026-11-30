// Claude 연결 (화면): 앱(main)이 부탁한 일(글 위치 찾기·논문 열기·확인 창)을 하고, Claude가 바꾼 것을 알리고 되돌린다.
import * as pdfjsLib from 'pdfjs-dist';
import type { ClaudeChange, NormRect, RendererTask } from '../../shared/types';
import { openPdfCopy, reasonOf } from '../pdf-copy';
import { buildIndex, findMatches, rangeRects } from '../textfind';
import { el, escapeHtml, toast } from '../ui';
import { mergeRects } from './annotations';
import type { RendererContext, RendererModule } from './types';

export const claudeLinkModule: RendererModule = {
  id: 'claude-link',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;

    // ---- 글 위치 찾기: 본문 화면과 같은 방법(pdf.js 글자 층)으로 따로 그려 잰다. 보고 있는 논문과 상관없다 ----
    const locate = async (docId: string, pageNo: number, quote: string, occurrence: number | null) => {
      const pdf = await openPdfCopy(api, docId);
      const host = el('div', { 'aria-hidden': 'true' });
      try {
        if (pageNo > pdf.numPages) throw new Error(`이 문서는 ${pdf.numPages}쪽까지예요.`);
        const page = await pdf.getPage(pageNo);
        const viewport = page.getViewport({ scale: 1.5 });
        host.style.cssText = `position:fixed;left:-20000px;top:0;width:${viewport.width}px;height:${viewport.height}px;--scale-factor:1.5`;
        const layer = el('div', { class: 'textLayer' });
        host.appendChild(layer);
        document.body.appendChild(host);
        const content = await page.getTextContent();
        const text = new pdfjsLib.TextLayer({ textContentSource: content, container: layer, viewport });
        await text.render();
        const pieces = content.items.flatMap((i) => ('str' in i ? [{ str: i.str, eol: i.hasEOL }] : []));
        const matches = findMatches(buildIndex(pieces), quote);
        const hit = matches.length === 1 ? matches[0] : occurrence ? matches[occurrence - 1] : undefined;
        let rects: NormRect[] = [];
        let found = '';
        if (hit) {
          const box = host.getBoundingClientRect();
          for (const s of hit.spans) {
            const node = text.textDivs[s.item]?.firstChild;
            found += pieces[s.item].str.slice(s.start, s.end) + (pieces[s.item].eol ? ' ' : '');
            if (!node) continue;
            const range = document.createRange();
            range.setStart(node, s.start);
            range.setEnd(node, s.end);
            rects.push(...rangeRects(range, box));
          }
          rects = mergeRects(rects);
        }
        return { count: matches.length, text: found.replace(/\s+/g, ' ').trim() || quote, rects };
      } finally {
        host.remove();
        void pdf.destroy();
      }
    };

    // ---- 확인 창: 다른 확인 창과 섞이지 않게 따로 둔다. 처음 초점은 [취소]이고, 잠깐 동안은 허락을 누를 수 없다(무심코 누르지 않게) ----
    const confirmDlg = document.getElementById('claude-confirm') as HTMLDialogElement;
    const ask = (t: Extract<RendererTask, { kind: 'confirm' }>) =>
      new Promise<boolean>((resolve) => {
        const yes = confirmDlg.querySelector<HTMLButtonElement>('[data-act=yes]')!;
        const no = confirmDlg.querySelector<HTMLButtonElement>('[data-act=no]')!;
        confirmDlg.querySelector('h3')!.textContent = t.title;
        confirmDlg.querySelector('.cc-msg')!.textContent = t.message;
        yes.textContent = t.ok;
        yes.disabled = true;
        const enable = setTimeout(() => (yes.disabled = false), 1200);
        const expire = setTimeout(() => finish(false), t.expiresMs);
        const finish = (ok: boolean) => {
          clearTimeout(enable);
          clearTimeout(expire);
          yes.onclick = no.onclick = confirmDlg.oncancel = null;
          confirmDlg.close();
          resolve(ok);
        };
        // 화면 안의 코드가 아니라 사람이 누른 것만 받는다
        yes.onclick = (e) => e.isTrusted && !yes.disabled && finish(true);
        no.onclick = () => finish(false);
        confirmDlg.oncancel = (e) => {
          e.preventDefault();
          finish(false);
        };
        confirmDlg.showModal();
        no.focus();
      });

    const run = async (t: RendererTask): Promise<unknown> => {
      switch (t.kind) {
        case 'locate':
          return locate(t.docId, t.page, t.quote, t.occurrence);
        case 'confirm':
          return ask(t);
        case 'open': {
          await ctx.openPath(t.path);
          // 그 위치의 파일이 다른 것으로 바뀌었을 수 있다
          if (ctx.currentDoc()?.id !== t.docId) throw new Error('파일의 내용이 바뀌어서 다른 문서가 열렸어요.');
          const pages = ctx.viewer.pages.length;
          const page = t.page ? Math.min(t.page, pages) : null;
          // 지난번에 읽던 쪽으로 가는 것보다 나중에 옮긴다
          if (page) setTimeout(() => ctx.currentDoc()?.id === t.docId && ctx.viewer.scrollTo(page), 400);
          return { pages };
        }
        case 'markdown':
          return new Promise<null>((done) => bus.emit('markdown:need', { docIds: t.docIds, progress: () => undefined, done: () => done(null) }));
        case 'link-folder':
          bus.emit('folder:action', { action: 'link', collectionId: t.collectionId });
          return null;
      }
    };
    api.onRendererTask(async ({ id, task }) => {
      try {
        await api.rendererTaskDone({ id, value: await run(task) });
      } catch (err) {
        await api.rendererTaskDone({ id, error: reasonOf(err) });
      }
    });

    // ---- Claude가 한 변경 ----
    const dlg = document.getElementById('claude-changes') as HTMLDialogElement;
    const listEl = dlg.querySelector<HTMLElement>('.cc-list')!;
    let changes: ClaudeChange[] = [];
    const render = () => {
      listEl.innerHTML = changes.length
        ? changes
            .map(
              (c) => `<li class="${c.undone ? 'undone' : ''}"><div><b>${escapeHtml(c.summary)}</b><small>${new Date(c.at).toLocaleString('ko-KR')}${c.undone ? ' · 되돌림' : ''}</small></div>
                ${c.undoable ? `<button type="button" data-change="${c.id}" data-redo="${c.undone ? 1 : ''}">${c.undone ? '다시 하기' : '되돌리기'}</button>` : '<small class="cc-no">기록만</small>'}</li>`,
            )
            .join('')
        : '<li><small>아직 Claude가 바꾼 것이 없어요.</small></li>';
    };
    const reload = async () => {
      changes = await api.claudeChanges();
      render();
    };
    /** 되돌리거나 다시 한다. 할 수 없으면 이유를 알린다 */
    const revert = async (c: ClaudeChange, redo: boolean) => {
      const why = await api.revertClaudeChange(c.id, redo).catch(reasonOf);
      if (why) toast({ title: redo ? '다시 하지 못했어요' : '되돌리지 못했어요', text: `${c.summary} — ${why}`, kind: 'warn', timeout: 9000 });
      else if (redo) recent.push(c);
      else recent = recent.filter((x) => x.id !== c.id);
      await reload();
      return !why;
    };
    listEl.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-change]');
      const c = changes.find((x) => x.id === btn?.dataset.change);
      if (!btn || !c) return;
      btn.disabled = true;
      await revert(c, !!btn.dataset.redo);
    });
    const open = async () => {
      await reload();
      if (!dlg.open) dlg.showModal();
    };
    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'claude-changes') void open();
    });

    /** 라이브러리에서 Ctrl+Z로 되돌릴 것 (이번에 켠 동안 Claude가 한 변경, 나중 것부터) */
    let recent: ClaudeChange[] = [];
    document.addEventListener('keydown', (e) => {
      if (e.defaultPrevented || document.body.dataset.view !== 'home' || document.querySelector('dialog[open]')) return;
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
      if (typing || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
      const c = recent.pop();
      if (!c) return;
      e.preventDefault();
      void revert(c, false).then((ok) => ok && toast({ title: '되돌렸어요', text: c.summary, kind: 'ok' }));
    });

    let closeToast: (() => void) | null = null;
    api.onClaudeChanged(async ({ change, docIds }) => {
      const doc = ctx.currentDoc();
      for (const docId of docIds) bus.emit('annotations:changed', { docId });
      bus.emit('library:changed', undefined);
      if (doc && docIds.includes(doc.id)) {
        const [lib, paper] = await Promise.all([api.listLibrary(), api.getPaper(doc.id)]);
        const now = lib.find((i) => i.doc.id === doc.id)?.doc;
        if (ctx.currentDoc()?.id === doc.id) {
          // 라이브러리에서 지운 문서를 계속 열어 두면, 거기에 남기는 메모가 안 보이는 곳에 쌓인다
          if (!now) await ctx.goHome();
          else bus.emit('document:updated', { doc: now });
          if (now && paper) bus.emit('paper:changed', { docId: doc.id, paper });
        }
      }
      if (dlg.open) await reload();
      if (!change) return;
      if (change.undoable) {
        // 보고 있는 논문의 변경이면 그 논문의 Ctrl+Z 차례에 넣는다
        if (doc && change.docIds.includes(doc.id)) {
          bus.emit('undo:push', {
            label: `Claude: ${change.summary}`,
            undo: () => revert(change, false),
            redo: () => revert(change, true),
          });
        }
        recent.push(change);
      }
      // 여러 개를 이어서 바꿔도 알림이 화면을 덮지 않게 마지막 것만 보여 준다 (나머지는 [모두 보기])
      closeToast?.();
      closeToast = toast({
        title: 'Claude가 한 일이에요',
        text: change.summary,
        actions: [
          ...(change.undoable ? [{ label: '되돌리기', run: () => void revert(change, false) }] : []),
          { label: '모두 보기', run: () => void open() },
        ],
        timeout: 10000,
      });
    });

    void api.claudeLinkReady();
  },
};
