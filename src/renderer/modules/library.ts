// 라이브러리 (홈 화면): 왼쪽 컬렉션 트리, 가운데 논문 목록(표) 또는 카드.
// 정렬·검색(메모·하이라이트 포함)·끌어다 분류·우클릭 메뉴·더블클릭으로 열기.
import { formatAuthor, shortAuthors } from '../../shared/paper';
import type { Collection, LibraryItem, ReadStatus } from '../../shared/types';
import { appAlert, appConfirm, askText, escapeHtml } from '../ui';
import type { RendererContext, RendererModule } from './types';

type SortKey = 'author' | 'year' | 'title' | 'journal' | 'added' | 'index' | 'star' | 'status' | 'progress';
type ViewMode = 'list' | 'cards';
const DRAG_TYPE = 'application/x-paper-ids';
const VIEW_KEY = 'library.view';

interface Row {
  item: LibraryItem;
  author: string;
  year: string;
  title: string;
  journal: string;
  added: string;
  index: string;
  star: string;
  status: string;
  progress: string;
}

const toRow = (item: LibraryItem): Row => {
  const p = item.paper;
  return {
    item,
    author: p ? shortAuthors(p.authors) : '',
    year: p?.isPaper && p.year ? String(p.year) : '',
    title: p?.title || item.doc.fileName.replace(/\.pdf$/i, ''),
    journal: p?.journal ?? '',
    added: item.doc.addedAt,
    index: p?.isPaper ? p.indexing.join(', ') : '',
    star: item.doc.starred ? '★' : '',
    // 정렬용: 읽는 중 → 안 읽음 → 다 읽음
    status: item.doc.readStatus === 'reading' ? '1' : item.doc.readStatus === 'done' ? '3' : '2',
    progress: item.doc.pageCount ? String(Math.round((item.doc.lastPage / item.doc.pageCount) * 1000)).padStart(4, '0') : '',
  };
};

const STATUS_LABEL: Record<string, string> = { '': '안 읽음', reading: '읽는 중', done: '다 읽음' };
const statusHtml = (it: LibraryItem) =>
  `<button type="button" class="status-pill s-${it.doc.readStatus || 'new'}" data-status="${it.doc.id}" title="눌러서 읽기 상태 바꾸기">${STATUS_LABEL[it.doc.readStatus]}</button>`;
const progressHtml = (it: LibraryItem) => {
  const { lastPage, pageCount } = it.doc;
  if (!pageCount || !lastPage) return '';
  const pct = Math.min(100, Math.round((lastPage / pageCount) * 100));
  return `<span class="progress" title="마지막으로 본 쪽 ${lastPage} / ${pageCount}"><span class="bar"><i style="width:${pct}%"></i></span>${lastPage}/${pageCount}쪽</span>`;
};
/** 제목 옆 작은 표시: 번역본·메모 수 */
const extrasHtml = (it: LibraryItem) =>
  (it.hasTranslation ? '<span class="mini-tag ko" title="한국어 번역본 있음">번역본</span>' : '') +
  (it.annotationCount ? `<span class="mini-tag" title="하이라이트·메모">✎ ${it.annotationCount}</span>` : '');

/** 등재 표시 (등재 목록을 가져온 뒤에만 보인다) */
const indexHtml = (it: LibraryItem) => {
  const p = it.paper;
  if (!p?.isPaper) return '';
  if (!p.indexing.length) return '<span class="idx-none">-</span>';
  return p.indexing.map((l) => `<span class="idx-badge${/KCI/.test(l) ? ' kci' : /SCOPUS/.test(l) ? ' scopus' : l === 'DOAJ' ? ' doaj' : ''}">${escapeHtml(l)}</span>`).join('');
};
const INDEX_GROUPS: Record<string, (l: string[]) => boolean> = {
  wos: (l) => l.some((x) => ['SSCI', 'SCIE', 'A&HCI'].includes(x)),
  ESCI: (l) => l.includes('ESCI'),
  SCOPUS: (l) => l.includes('SCOPUS'),
  kci: (l) => l.some((x) => x.startsWith('KCI')),
  DOAJ: (l) => l.includes('DOAJ'),
  none: (l) => !l.length,
};

export const libraryModule: RendererModule = {
  id: 'library',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    const treeEl = document.getElementById('lib-tree')!;
    const tableWrap = document.querySelector<HTMLElement>('.lib-table-wrap')!;
    const tbody = document.querySelector<HTMLElement>('#lib-table tbody')!;
    const thead = document.querySelector<HTMLElement>('#lib-table thead')!;
    const cardsEl = document.getElementById('lib-cards')!;
    const titleEl = document.getElementById('lib-title')!;
    const countEl = document.getElementById('lib-count')!;
    const searchEl = document.getElementById('lib-search') as HTMLInputElement;
    const papersOnlyEl = document.getElementById('lib-papers-only') as HTMLInputElement;
    const indexFilterEl = document.getElementById('lib-index-filter') as HTMLSelectElement;
    const starredOnlyEl = document.getElementById('lib-starred-only') as HTMLInputElement;
    const starBtn = (it: LibraryItem) =>
      `<button class="star-btn${it.doc.starred ? ' on' : ''}" data-star="${it.doc.id}" title="${it.doc.starred ? '중요 표시 끄기' : '중요 표시'}">${it.doc.starred ? '★' : '☆'}</button>`;
    const unlinkBtn = document.getElementById('lib-unlink') as HTMLButtonElement;
    const menu = document.getElementById('ctx-menu')!;
    const viewBtns = document.querySelectorAll<HTMLButtonElement>('[data-view-mode]');

    let items: LibraryItem[] = [];
    let collections: Collection[] = [];
    let node = 'all'; // 'all' | 'unfiled' | 컬렉션 id
    let sort: { key: SortKey; dir: 1 | -1 } = { key: 'added', dir: -1 };
    let selected = new Set<string>();
    let anchor: string | null = null;
    let visible: Row[] = [];
    let view: ViewMode = localStorage.getItem(VIEW_KEY) === 'cards' ? 'cards' : 'list';
    /** 학술지 등재 목록을 가져왔는지 (없으면 등재 칸·거르기를 숨긴다: 모든 논문에 '확인 필요'가 붙어 오류처럼 보였음) */
    let hasIndexLists = false;

    const isCollection = (id: string) => collections.some((c) => c.id === id);
    const collName = (id: string) => collections.find((c) => c.id === id)?.name ?? '';

    // ---- 트리 ----
    const renderTree = () => {
      const count = (id: string) => items.filter((i) => i.collectionIds.includes(id)).length;
      const nodeHtml = (id: string, name: string, n: number, extra = '') =>
        `<div class="node${node === id ? ' selected' : ''}" data-node="${id}" ${extra}><span class="name">${escapeHtml(name)}</span><span class="count">${n}</span></div>`;
      const branch = (parentId: string | null): string => {
        const kids = collections.filter((c) => c.parentId === parentId);
        if (!kids.length) return '';
        return `<ul>${kids.map((c) => `<li>${nodeHtml(c.id, `📁 ${c.name}`, count(c.id), 'data-coll="1"')}${branch(c.id)}</li>`).join('')}</ul>`;
      };
      treeEl.innerHTML =
        `<li>${nodeHtml('all', '📚 전체', items.length)}</li>` +
        `<li>${nodeHtml('unfiled', '📄 미분류', items.filter((i) => !i.collectionIds.length).length)}</li>` +
        branch(null).replace(/^<ul>|<\/ul>$/g, '');
    };

    // ---- 목록·카드 ----
    const computeRows = () => {
      const q = searchEl.value.trim().toLowerCase();
      let rows = items
        .filter((i) => node === 'all' || (node === 'unfiled' ? !i.collectionIds.length : i.collectionIds.includes(node)))
        .filter((i) => !papersOnlyEl.checked || i.paper?.isPaper)
        .filter((i) => !starredOnlyEl.checked || i.doc.starred)
        .filter((i) => !indexFilterEl.value || (!!i.paper?.isPaper && INDEX_GROUPS[indexFilterEl.value](i.paper.indexing)))
        .map(toRow);
      if (q) {
        rows = rows.filter((r) =>
          [r.title, r.journal, r.item.doc.fileName, r.year, r.item.annotationText, ...(r.item.paper?.authors.map(formatAuthor) ?? [])]
            .join(' ')
            .toLowerCase()
            .includes(q),
        );
      }
      const { key, dir } = sort;
      rows.sort((a, b) => {
        const va = a[key];
        const vb = b[key];
        if (!va && vb) return 1; // 빈 칸은 항상 아래로
        if (va && !vb) return -1;
        return va.localeCompare(vb, 'ko', { numeric: true }) * dir;
      });
      return rows;
    };

    const emptyText = () => (items.length ? '조건에 맞는 문서가 없습니다.' : '');

    const renderList = (rows: Row[]) => {
      thead.querySelectorAll<HTMLElement>('th').forEach((th) => {
        th.classList.toggle('asc', th.dataset.sort === sort.key && sort.dir === 1);
        th.classList.toggle('desc', th.dataset.sort === sort.key && sort.dir === -1);
      });
      if (!rows.length) {
        tbody.innerHTML = items.length ? `<tr><td class="empty" colspan="9">${emptyText()}</td></tr>` : '';
        return;
      }
      tbody.innerHTML = rows
        .map((r) => {
          const id = r.item.doc.id;
          const tag = r.item.paper?.isPaper ? '' : '<span class="tag-doc">PDF</span>';
          return `<tr draggable="true" data-id="${id}" class="${selected.has(id) ? 'selected' : ''}${r.item.doc.starred ? ' starred' : ''}" title="${escapeHtml(r.item.doc.path)}">
            <td class="star-cell">${starBtn(r.item)}</td>
            <td class="status-cell">${statusHtml(r.item)}</td>
            <td>${escapeHtml(r.author)}</td>
            <td>${escapeHtml(r.year)}</td>
            <td class="title">${tag}${escapeHtml(r.title)}${extrasHtml(r.item)}</td>
            <td>${escapeHtml(r.journal)}</td>
            <td class="idx-cell idx-col">${indexHtml(r.item)}</td>
            <td class="progress-cell">${progressHtml(r.item)}</td>
            <td class="added-cell">${new Date(r.added).toLocaleDateString('ko-KR')}<button type="button" class="row-more" data-more="${id}" title="더 보기 (컬렉션·상태·파일 위치)" aria-label="더 보기">⋯</button></td>
          </tr>`;
        })
        .join('');
    };

    const renderCards = (rows: Row[]) => {
      if (!rows.length) {
        cardsEl.innerHTML = items.length ? `<p class="empty">${emptyText()}</p>` : '';
        return;
      }
      cardsEl.innerHTML = rows
        .map((r) => {
          const it = r.item;
          const id = it.doc.id;
          const byline = [r.author, r.year && `(${r.year})`].filter(Boolean).join(' ');
          const tags = it.collectionIds
            .map(collName)
            .filter(Boolean)
            .map((n) => `<span class="coll-tag">${escapeHtml(n)}</span>`)
            .join('');
          const preview = it.preview
            .map(
              (p) => `<li style="--c:${p.color}" class="${p.note ? 'is-note' : ''}">
                <span class="pv-text">${p.note ? `✎ ${escapeHtml(p.note)}` : `“${escapeHtml(p.text)}”`}</span></li>`,
            )
            .join('');
          return `<article class="paper-card${selected.has(id) ? ' selected' : ''}${it.doc.starred ? ' starred' : ''}" draggable="true" data-id="${id}" title="${escapeHtml(it.doc.path)}">
            ${starBtn(it)}
            <h3>${it.paper?.isPaper ? '' : '<span class="tag-doc">PDF</span>'}${escapeHtml(r.title)}</h3>
            ${byline ? `<p class="byline">${escapeHtml(byline)}</p>` : ''}
            ${r.journal ? `<p class="journal">${escapeHtml(r.journal)}</p>` : ''}
            <div class="card-meta">${statusHtml(it)}${progressHtml(it)}${it.hasTranslation ? '<span class="mini-tag ko">번역본</span>' : ''}</div>
            ${it.paper?.isPaper && hasIndexLists && it.paper.indexing.length ? `<div class="idx-badges">${indexHtml(it)}</div>` : ''}
            ${tags ? `<div class="coll-tags">${tags}</div>` : ''}
            <p class="ann-count">하이라이트 ${it.annotationCount - it.noteCount} · 메모 ${it.noteCount}</p>
            ${preview ? `<ul class="preview">${preview}</ul>` : '<p class="preview-empty">아직 하이라이트·메모가 없습니다.</p>'}
          </article>`;
        })
        .join('');
    };

    const renderMain = () => {
      visible = computeRows();
      titleEl.textContent =
        node === 'all' ? '전체' : node === 'unfiled' ? '미분류' : (collName(node) || '전체');
      countEl.textContent = `${visible.length}개`;
      unlinkBtn.hidden = !(isCollection(node) && selected.size);
      tableWrap.hidden = view !== 'list' || !items.length;
      document.getElementById('lib-table')!.classList.toggle('no-index', !hasIndexLists);
      indexFilterEl.hidden = !hasIndexLists;
      onboardEl.hidden = !!items.length;
      if (!items.length) void renderOnboarding();
      cardsEl.hidden = view !== 'cards' || !items.length;
      viewBtns.forEach((b) => b.classList.toggle('active', b.dataset.viewMode === view));
      if (view === 'list') renderList(visible);
      else renderCards(visible);
    };

    /** 선택 표시만 바꾼다 (요소를 다시 만들면 더블클릭이 끊긴다) */
    const updateSelection = () => {
      document.querySelectorAll<HTMLElement>('#lib-table tr[data-id], #lib-cards [data-id]').forEach((el) =>
        el.classList.toggle('selected', selected.has(el.dataset.id!)),
      );
      unlinkBtn.hidden = !(isCollection(node) && selected.size);
    };

    const render = () => {
      renderTree();
      renderMain();
    };

    const reload = async () => {
      let lists: unknown[];
      [items, collections, lists] = await Promise.all([api.listLibrary(), api.listCollections(), api.listJournalLists()]);
      hasIndexLists = lists.length > 0;
      if (node !== 'all' && node !== 'unfiled' && !isCollection(node)) node = 'all';
      const ids = new Set(items.map((i) => i.doc.id));
      selected = new Set([...selected].filter((id) => ids.has(id)));
      render();
    };

    // ---- 보기·정렬·검색 ----
    viewBtns.forEach((b) =>
      b.addEventListener('click', () => {
        view = b.dataset.viewMode as ViewMode;
        localStorage.setItem(VIEW_KEY, view);
        renderMain();
      }),
    );
    thead.addEventListener('click', (e) => {
      const key = (e.target as HTMLElement).closest<HTMLElement>('th')?.dataset.sort as SortKey | undefined;
      if (!key) return;
      sort = sort.key === key ? { key, dir: sort.dir === 1 ? -1 : 1 } : { key, dir: key === 'added' || key === 'year' ? -1 : 1 };
      renderMain();
    });
    searchEl.addEventListener('input', renderMain);
    papersOnlyEl.addEventListener('change', renderMain);
    starredOnlyEl.addEventListener('change', renderMain);
    indexFilterEl.addEventListener('change', renderMain);

    // ---- 읽기 상태 ----
    const NEXT: Record<string, ReadStatus> = { '': 'reading', reading: 'done', done: '' };
    const setStatus = async (ids: string[], st: ReadStatus) => {
      await api.setReadStatus(ids, st);
      await reload();
    };

    // ---- 첫 실행 안내 (라이브러리가 비었을 때) ----
    const onboardEl = document.getElementById('lib-onboard')!;
    const renderOnboarding = async () => {
      const [s, login] = await Promise.all([api.getSettings(), api.cliLoginState().catch(() => 'unknown' as const)]);
      const claudeOk = s.claudeProvider === 'api' ? s.hasApiKey : !!s.cliPath && login === 'in';
      const step = (done: boolean, n: number, title: string, desc: string, action: string) =>
        `<li class="ob-step${done ? ' done' : ''}"><span class="ob-num">${done ? '✓' : n}</span><div><b>${title}</b><p>${desc}</p></div>${action}</li>`;
      onboardEl.innerHTML = `
        <div class="ob-hero"><h2>논문을 받으면, 바로 읽고 정리하세요</h2>
          <p>다운로드한 논문이 저절로 이곳에 모이고, 한국어 번역본과 함께 나란히 읽으며 하이라이트·메모하고, 궁금한 건 Claude에게 물을 수 있어요.</p></div>
        <ol class="ob-steps">
          ${step(claudeOk, 1, 'Claude 연결', claudeOk ? '연결됨 — 번역과 질문을 쓸 수 있어요.' : '번역·질문에 내 Claude 구독을 씁니다.', claudeOk ? '' : '<button type="button" data-ob="claude" class="primary">연결하기</button>')}
          ${step(!!s.paperFolder, 2, '논문 폴더', s.paperFolder ? escapeHtml(s.paperFolder) : '정리한 논문을 모아 둘 폴더를 고르세요.', `<button type="button" data-ob="folder">${s.paperFolder ? '바꾸기' : '고르기'}</button>`)}
          ${step(s.watchEnabled, 3, '다운로드 폴더 지켜보기', s.watchEnabled ? `${escapeHtml(s.watchFolder)}에 새 PDF가 생기면 바로 라이브러리에 넣어요.` : '켜 두면 내려받은 논문이 저절로 들어와요.', `<button type="button" data-ob="watch">${s.watchEnabled ? '끄기' : '켜기'}</button>`)}
        </ol>
        <div class="ob-drop" data-ob="open"><b>PDF를 여기에 끌어다 놓거나 눌러서 고르세요</b><span>논문이면 서지(저자·연도·학술지)를 찾아 정리해 드려요</span></div>`;
    };
    onboardEl.addEventListener('click', async (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-ob]')?.dataset.ob;
      if (act === 'claude') window.dispatchEvent(new CustomEvent('app:command', { detail: 'settings' }));
      else if (act === 'folder') await api.choosePaperFolder();
      else if (act === 'watch') {
        const s = await api.getSettings();
        await api.setPreference('watchEnabled', s.watchEnabled ? '0' : '1');
      } else if (act === 'open') window.dispatchEvent(new CustomEvent('app:command', { detail: 'open' }));
      if (act && act !== 'open' && act !== 'claude') await renderOnboarding();
    });

    // ---- 목록·카드 공통 조작 ----
    const idOf = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id;
    const openItem = async (id: string) => {
      const item = items.find((i) => i.doc.id === id);
      if (!item) return;
      try {
        await ctx.openPath(item.doc.path);
      } catch {
        void appAlert(`${item.doc.path}\n\n파일을 옮겼다면 새 위치에서 한 번 열어 주세요. 하이라이트·서지는 그대로 연결됩니다.`, '파일을 찾을 수 없습니다');
      }
    };

    const toggleStar = async (ids: string[], on: boolean) => {
      await api.setStarred(ids, on);
      await reload();
      const cur = ctx.currentDoc();
      if (cur && ids.includes(cur.id)) bus.emit('document:updated', { doc: { ...cur, starred: on } });
    };
    for (const container of [tbody, cardsEl]) {
      container.addEventListener(
        'click',
        (e) => {
          const b = (e.target as HTMLElement).closest<HTMLElement>('[data-star]');
          if (!b) return;
          e.stopPropagation();
          const it = items.find((i) => i.doc.id === b.dataset.star);
          if (it) void toggleStar([it.doc.id], !it.doc.starred);
        },
        true,
      );
      container.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('[data-star]')) e.stopImmediatePropagation();
      }, true);
      container.addEventListener('click', (e) => {
        const id = idOf(e);
        if (!id) return;
        if (e.shiftKey && anchor) {
          const ids = visible.map((r) => r.item.doc.id);
          const [a, b] = [ids.indexOf(anchor), ids.indexOf(id)].sort((x, y) => x - y);
          selected = new Set(ids.slice(a, b + 1));
        } else if (e.ctrlKey || e.metaKey) {
          if (selected.has(id)) selected.delete(id);
          else selected.add(id);
          anchor = id;
        } else {
          selected = new Set([id]);
          anchor = id;
        }
        updateSelection();
      });
      container.addEventListener('dblclick', (e) => {
        const id = idOf(e);
        if (id) void openItem(id);
      });
      container.addEventListener('dragstart', (e) => {
        const id = idOf(e);
        if (!id) return;
        if (!selected.has(id)) {
          selected = new Set([id]);
          anchor = id;
          updateSelection();
        }
        e.dataTransfer!.setData(DRAG_TYPE, JSON.stringify([...selected]));
        e.dataTransfer!.effectAllowed = 'copy';
      });
      container.addEventListener('click', (e) => {
        const t = e.target as HTMLElement;
        const sid = t.closest<HTMLElement>('[data-status]')?.dataset.status;
        if (sid) {
          e.stopPropagation();
          const it = items.find((i) => i.doc.id === sid);
          if (it) void setStatus([sid], NEXT[it.doc.readStatus]);
          return;
        }
        const mid = t.closest<HTMLElement>('[data-more]')?.dataset.more;
        if (mid) {
          e.stopPropagation();
          if (!selected.has(mid)) {
            selected = new Set([mid]);
            anchor = mid;
            updateSelection();
          }
          const r = t.getBoundingClientRect();
          showMenu(r.left, r.bottom + 2);
        }
      }, true);
      container.addEventListener('contextmenu', (e) => {
        const id = idOf(e);
        if (!id) return;
        e.preventDefault();
        if (!selected.has(id)) {
          selected = new Set([id]);
          anchor = id;
          updateSelection();
        }
        showMenu(e.clientX, e.clientY);
      });
    }

    const unlink = async () => {
      if (!isCollection(node) || !selected.size) return;
      await api.removeFromCollection(node, [...selected]);
      selected.clear();
      await reload();
    };
    unlinkBtn.addEventListener('click', unlink);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hideMenu();
      if (document.body.dataset.view !== 'home' || document.querySelector('dialog[open]')) return;
      if (e.key === 'Delete' && e.target === document.body) void unlink();
      if (e.key === 'a' && e.ctrlKey && e.target === document.body) {
        e.preventDefault();
        selected = new Set(visible.map((r) => r.item.doc.id));
        updateSelection();
      }
    });

    // ---- 우클릭 메뉴 ----
    const hideMenu = () => (menu.hidden = true);
    const showMenu = (x: number, y: number) => {
      const ids = [...selected];
      const sel = items.filter((i) => ids.includes(i.doc.id));
      const depth = (c: Collection): number => (c.parentId ? 1 + depth(collections.find((p) => p.id === c.parentId)!) : 0);
      const ordered: Collection[] = [];
      const walk = (parentId: string | null) =>
        collections.filter((c) => c.parentId === parentId).forEach((c) => (ordered.push(c), walk(c.id)));
      walk(null);
      const collItems = ordered
        .map((c) => {
          const inAll = sel.every((i) => i.collectionIds.includes(c.id));
          const inSome = !inAll && sel.some((i) => i.collectionIds.includes(c.id));
          return `<li data-menu="toggle" data-coll-id="${c.id}" data-in="${inAll ? 1 : 0}" style="padding-left:${10 + depth(c) * 14}px">
            <span class="chk">${inAll ? '☑' : inSome ? '▣' : '☐'}</span>${escapeHtml(c.name)}</li>`;
        })
        .join('');
      menu.innerHTML = `
        <li data-menu="open">${ids.length > 1 ? `열기 (첫 번째)` : '열기'}</li>
        <li data-menu="star">${sel.every((i) => i.doc.starred) ? '☆ 중요 표시 끄기' : '★ 중요 표시'}</li>
        <li data-menu="st-done">✓ 다 읽음으로 표시</li>
        <li data-menu="st-reading">읽는 중으로 표시</li>
        <li data-menu="st-new">안 읽음으로 표시</li>
        <li class="sep"></li>
        <li class="has-sub">컬렉션에 추가 ▸
          <ul class="submenu">${collItems || '<li class="disabled">컬렉션이 없습니다</li>'}
            <li class="sep"></li><li data-menu="new">＋ 새 컬렉션 만들어 넣기…</li></ul>
        </li>
        ${isCollection(node) ? `<li data-menu="unlink">"${escapeHtml(collName(node))}"에서 빼기</li>` : ''}
        ${ids.length === 1 ? '<li class="sep"></li><li data-menu="reveal">파일 위치 보기</li>' : ''}`;
      menu.hidden = false;
      const { innerWidth: w, innerHeight: h } = window;
      menu.style.left = `${Math.min(x, w - menu.offsetWidth - 8)}px`;
      menu.style.top = `${Math.min(y, h - menu.offsetHeight - 8)}px`;
      menu.classList.toggle('flip', x + menu.offsetWidth + 240 > w);
    };
    document.addEventListener('mousedown', (e) => {
      if (!menu.hidden && !menu.contains(e.target as Node)) hideMenu();
    });
    menu.addEventListener('click', async (e) => {
      const li = (e.target as HTMLElement).closest<HTMLElement>('[data-menu]');
      if (!li) return;
      const ids = [...selected];
      const act = li.dataset.menu;
      if (act === 'toggle') {
        // 체크 표시만 바꾸고 메뉴는 열어 둔다 (여러 컬렉션을 연달아 고를 수 있게)
        const cid = li.dataset.collId!;
        if (li.dataset.in === '1') await api.removeFromCollection(cid, ids);
        else await api.addToCollection(cid, ids);
        const rect = menu.getBoundingClientRect();
        await reload();
        showMenu(rect.left, rect.top);
        return;
      }
      hideMenu();
      if (act === 'open' && ids[0]) await openItem(ids[0]);
      else if (act === 'star') await toggleStar(ids, !items.filter((i) => ids.includes(i.doc.id)).every((i) => i.doc.starred));
      else if (act === 'unlink') await unlink();
      else if (act === 'st-done') await setStatus(ids, 'done');
      else if (act === 'st-reading') await setStatus(ids, 'reading');
      else if (act === 'st-new') await setStatus(ids, '');
      else if (act === 'new') {
        const name = await askText({ title: '새 컬렉션 이름', placeholder: '예: 학위논문 선행연구' });
        if (!name) return;
        const c = await api.createCollection(name, null);
        await api.addToCollection(c.id, ids);
        await reload();
      } else if (act === 'reveal') {
        await api.revealDocument(ids[0]);
      }
    });

    // ---- 트리 조작 ----
    treeEl.addEventListener('click', (e) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>('[data-node]')?.dataset.node;
      if (!id) return;
      node = id;
      selected.clear();
      render();
    });
    treeEl.addEventListener('dblclick', (e) => {
      const n = (e.target as HTMLElement).closest<HTMLElement>('[data-coll]');
      if (n) void renameCollection(n.dataset.node!);
    });
    treeEl.addEventListener('dragover', (e) => {
      const n = (e.target as HTMLElement).closest<HTMLElement>('[data-coll]');
      if (!n || !e.dataTransfer?.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.stopPropagation();
      treeEl.querySelectorAll('.drop').forEach((x) => x !== n && x.classList.remove('drop'));
      n.classList.add('drop');
    });
    treeEl.addEventListener('dragleave', (e) => {
      (e.target as HTMLElement).closest<HTMLElement>('[data-coll]')?.classList.remove('drop');
    });
    treeEl.addEventListener('drop', async (e) => {
      const n = (e.target as HTMLElement).closest<HTMLElement>('[data-coll]');
      const raw = e.dataTransfer?.getData(DRAG_TYPE);
      if (!n || !raw) return;
      e.preventDefault();
      e.stopPropagation();
      n.classList.remove('drop');
      await api.addToCollection(n.dataset.node!, JSON.parse(raw) as string[]);
      await reload();
    });

    const createCollection = async (parentId: string | null) => {
      const name = await askText({ title: parentId ? '하위 컬렉션 이름' : '새 컬렉션 이름', placeholder: '예: 학위논문 선행연구' });
      if (!name) return;
      const c = await api.createCollection(name, parentId);
      node = c.id;
      await reload();
    };
    const renameCollection = async (id: string) => {
      const c = collections.find((x) => x.id === id);
      if (!c) return;
      const name = await askText({ title: '컬렉션 이름 변경', initial: c.name });
      if (!name) return;
      await api.renameCollection(id, name);
      await reload();
    };
    const needCollection = () => {
      if (isCollection(node)) return true;
      void appAlert('왼쪽에서 컬렉션을 먼저 고르세요.');
      return false;
    };

    document.querySelector('[data-lib=new]')!.addEventListener('click', () => void createCollection(null));
    document.querySelector('[data-lib=sub]')!.addEventListener('click', () => needCollection() && void createCollection(node));
    document.querySelector('[data-lib=rename]')!.addEventListener('click', () => needCollection() && void renameCollection(node));
    document.querySelector('[data-lib=delete]')!.addEventListener('click', async () => {
      if (!needCollection()) return;
      const c = collections.find((x) => x.id === node)!;
      const hasKids = collections.some((x) => x.parentId === c.id);
      if (!(await appConfirm(`"${c.name}" 컬렉션${hasKids ? '과 하위 컬렉션' : ''}을 삭제할까요?\nPDF 파일과 하이라이트는 지워지지 않습니다.`, { ok: '삭제', danger: true }))) return;
      await api.deleteCollection(c.id);
      node = 'all';
      await reload();
    });

    bus.on('document:closed', () => void reload());
    bus.on('library:changed', () => void reload());
    void reload();
  },
};
