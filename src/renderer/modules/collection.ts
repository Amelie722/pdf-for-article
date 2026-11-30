// 모아보기: 모든 문서의 하이라이트·메모를 한 화면에서 거르고, 찾고, 복사한다.
import type { AnnotationWithDoc } from '../../shared/types';
import { appAlert, colorLabel, escapeHtml } from '../ui';
import { COLORS } from './annotations';
import type { RendererContext, RendererModule } from './types';

export const collectionModule: RendererModule = {
  id: 'collection',
  setup(ctx: RendererContext) {
    const { api, viewer } = ctx;
    const panel = document.getElementById('collection')!;
    const listEl = panel.querySelector<HTMLElement>('.collection-list')!;
    const scopeEl = panel.querySelector<HTMLSelectElement>('[name=scope]')!;
    const kindEl = panel.querySelector<HTMLSelectElement>('[name=kind]')!;
    const colorEl = panel.querySelector<HTMLSelectElement>('[name=color]')!;
    const searchEl = panel.querySelector<HTMLInputElement>('[name=q]')!;
    const statusEl = panel.querySelector<HTMLElement>('.collection-status')!;
    const fillColors = () => {
      const v = colorEl.value;
      colorEl.innerHTML = '<option value="">모든 표시</option>' + COLORS.map((c) => `<option value="${c.value}">● ${escapeHtml(colorLabel(c.value, c.label))}</option>`).join('');
      colorEl.value = v;
    };
    fillColors();
    window.addEventListener('app:color-labels', fillColors);

    let all: AnnotationWithDoc[] = [];
    /** 컬렉션 범위: 컬렉션 id → 그 안의 문서 id */
    let inColl = new Map<string, Set<string>>();

    const filtered = () => {
      const q = searchEl.value.trim().toLowerCase();
      const docId = ctx.currentDoc()?.id;
      return all.filter(
        (a) =>
          (scopeEl.value === 'all' || (scopeEl.value === 'current' ? a.docId === docId : !!inColl.get(scopeEl.value)?.has(a.docId))) &&
          (!kindEl.value || a.kind === kindEl.value) &&
          (!colorEl.value || a.color === colorEl.value) &&
          (!q || a.text.toLowerCase().includes(q) || a.note.toLowerCase().includes(q) || (a.ko ?? '').toLowerCase().includes(q) || a.fileName.toLowerCase().includes(q)),
      );
    };

    const render = () => {
      const rows = filtered();
      statusEl.textContent = `${rows.length}개`;
      if (!rows.length) {
        listEl.innerHTML = '<p class="empty">조건에 맞는 하이라이트·메모가 없습니다.</p>';
        return;
      }
      const groups = new Map<string, AnnotationWithDoc[]>();
      for (const a of rows) {
        if (!groups.has(a.docId)) groups.set(a.docId, []);
        groups.get(a.docId)!.push(a);
      }
      listEl.innerHTML = [...groups.values()]
        .map(
          (g) => `
        <section class="doc-group">
          <h3 title="${escapeHtml(g[0].path)}">${escapeHtml(g[0].fileName)} <small>${g.length}개</small></h3>
          ${g
            .map(
              (a) => `
            <article class="card" data-id="${a.id}" style="--c:${a.color}">
              <header><span class="page-tag">p.${a.page}</span>${a.kind === 'note' ? '<span class="kind-tag">메모</span>' : ''}</header>
              <blockquote>${escapeHtml(a.text)}</blockquote>
              ${a.ko ? `<blockquote class="ko-quote">${escapeHtml(a.ko)}</blockquote>` : ''}
              ${a.note ? `<p class="note">${escapeHtml(a.note)}</p>` : ''}
            </article>`,
            )
            .join('')}
        </section>`,
        )
        .join('');
    };

    const open = async () => {
      // 번역본 쪽에 짝으로 만든 항목은 원문 쪽과 같은 내용이라 한 번만 보여 준다
      const [anns, lib, colls] = await Promise.all([api.listAllAnnotations(), api.listLibrary(), api.listCollections()]);
      all = anns.filter((x) => x.side !== 'ko' || !x.linkId);
      inColl = new Map(colls.map((c) => [c.id, new Set(lib.filter((i) => i.collectionIds.includes(c.id)).map((i) => i.doc.id))]));
      const keep = scopeEl.value;
      scopeEl.innerHTML =
        (ctx.currentDoc() ? '<option value="current">이 논문</option>' : '') +
        '<option value="all">모든 논문</option>' +
        (colls.length ? `<optgroup label="컬렉션">${colls.map((c) => `<option value="${c.id}">📁 ${escapeHtml(c.name)}</option>`).join('')}</optgroup>` : '');
      scopeEl.value = [...scopeEl.options].some((o) => o.value === keep) ? keep : ctx.currentDoc() ? 'current' : 'all';
      if (opening) {
        scopeEl.value = opening;
        opening = '';
      }
      render();
      panel.hidden = false;
      searchEl.focus();
    };
    const close = () => (panel.hidden = true);
    /** 오른쪽 패널의 '모두 보기'에서 열 때 범위 */
    let opening = '';

    for (const input of [scopeEl, kindEl, colorEl]) input.addEventListener('change', render);
    searchEl.addEventListener('input', render);
    panel.querySelector('[data-act=close]')!.addEventListener('click', close);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !panel.hidden) close();
    });

    panel.querySelector('[data-act=copy]')!.addEventListener('click', async () => {
      const rows = filtered();
      const lines: string[] = [];
      let lastDoc = '';
      for (const a of rows) {
        if (a.docId !== lastDoc) {
          lines.push(`${lines.length ? '\n' : ''}## ${a.fileName}\n`);
          lastDoc = a.docId;
        }
        lines.push(`- (p.${a.page}) "${a.text}"`);
        if (a.ko) lines.push(`  - 번역: ${a.ko}`);
        if (a.note) lines.push(`  - 메모: ${a.note}`);
      }
      await navigator.clipboard.writeText(lines.join('\n'));
      statusEl.textContent = `${rows.length}개 복사됨`;
    });

    listEl.addEventListener('click', async (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('.card');
      const a = all.find((x) => x.id === card?.dataset.id);
      if (!a) return;
      // 뒤로 가기용: 메모 모음(이 범위·스크롤)을 기록. 문서를 연 뒤에 닫는다 (열기도 자리를 기록하는데, 그때도 메모 모음이 떠 있어야 같은 자리로 본다)
      ctx.bus.emit('nav:record', undefined);
      try {
        await ctx.openPath(a.path);
      } catch {
        void appAlert(`${a.path}\n\n파일을 옮겼다면 새 위치에서 한 번 열어 주세요. 하이라이트는 그대로 연결됩니다.`, '파일을 찾을 수 없습니다');
        return;
      } finally {
        close();
      }
      setTimeout(() => viewer.scrollTo(a.page, a.rects[0]?.y ?? 0), 50);
    });

    document.getElementById('btn-collection')!.addEventListener('click', open);
    // 뒤로 가기로 돌아올 때: 그 범위·스크롤 위치로
    ctx.bus.on('collection:open', async ({ scope, scrollTop }) => {
      opening = scope;
      await open();
      listEl.scrollTop = scrollTop;
    });
    window.addEventListener('app:command', (e) => {
      const d = (e as CustomEvent).detail;
      if (d === 'collection') void open();
      if (d === 'collection-current') {
        opening = 'current';
        void open();
      }
    });
  },
};
