// 라이브러리 (홈 화면): 왼쪽 컬렉션 트리, 가운데 논문 표. 정렬·검색·끌어다 분류·더블클릭으로 열기.
import { formatAuthor, shortAuthors } from '../../shared/paper';
import type { Collection, LibraryItem } from '../../shared/types';
import { askText, escapeHtml } from '../ui';
import type { RendererContext, RendererModule } from './types';

type SortKey = 'author' | 'year' | 'title' | 'journal' | 'added';
const DRAG_TYPE = 'application/x-paper-ids';

interface Row {
  item: LibraryItem;
  author: string;
  year: string;
  title: string;
  journal: string;
  added: string;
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
  };
};

export const libraryModule: RendererModule = {
  id: 'library',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    const treeEl = document.getElementById('lib-tree')!;
    const tbody = document.querySelector<HTMLElement>('#lib-table tbody')!;
    const thead = document.querySelector<HTMLElement>('#lib-table thead')!;
    const titleEl = document.getElementById('lib-title')!;
    const countEl = document.getElementById('lib-count')!;
    const searchEl = document.getElementById('lib-search') as HTMLInputElement;
    const papersOnlyEl = document.getElementById('lib-papers-only') as HTMLInputElement;
    const unlinkBtn = document.getElementById('lib-unlink') as HTMLButtonElement;

    let items: LibraryItem[] = [];
    let collections: Collection[] = [];
    let node = 'all'; // 'all' | 'unfiled' | 컬렉션 id
    let sort: { key: SortKey; dir: 1 | -1 } = { key: 'added', dir: -1 };
    let selected = new Set<string>();
    let anchor: string | null = null;
    let visible: Row[] = [];

    const isCollection = (id: string) => collections.some((c) => c.id === id);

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

    // ---- 표 ----
    const renderTable = () => {
      const q = searchEl.value.trim().toLowerCase();
      let rows = items
        .filter((i) => node === 'all' || (node === 'unfiled' ? !i.collectionIds.length : i.collectionIds.includes(node)))
        .filter((i) => !papersOnlyEl.checked || i.paper?.isPaper)
        .map(toRow);
      if (q) {
        rows = rows.filter((r) =>
          [r.title, r.journal, r.item.doc.fileName, r.year, ...(r.item.paper?.authors.map(formatAuthor) ?? [])]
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
      visible = rows;

      thead.querySelectorAll<HTMLElement>('th').forEach((th) => {
        th.classList.toggle('asc', th.dataset.sort === key && dir === 1);
        th.classList.toggle('desc', th.dataset.sort === key && dir === -1);
      });
      const nodeName =
        node === 'all' ? '전체' : node === 'unfiled' ? '미분류' : (collections.find((c) => c.id === node)?.name ?? '전체');
      titleEl.textContent = nodeName;
      countEl.textContent = `${rows.length}개`;
      unlinkBtn.hidden = !(isCollection(node) && selected.size);

      if (!rows.length) {
        tbody.innerHTML = `<tr><td class="empty" colspan="5">${
          items.length ? '조건에 맞는 문서가 없습니다.' : '아직 연 PDF가 없습니다. PDF를 창에 끌어다 놓거나 "PDF 열기"를 누르세요.'
        }</td></tr>`;
        return;
      }
      tbody.innerHTML = rows
        .map((r) => {
          const id = r.item.doc.id;
          const tag = r.item.paper?.isPaper ? '' : '<span class="tag-doc">PDF</span>';
          return `<tr draggable="true" data-id="${id}" class="${selected.has(id) ? 'selected' : ''}" title="${escapeHtml(r.item.doc.path)}">
            <td>${escapeHtml(r.author)}</td>
            <td>${escapeHtml(r.year)}</td>
            <td class="title">${tag}${escapeHtml(r.title)}</td>
            <td>${escapeHtml(r.journal)}</td>
            <td>${new Date(r.added).toLocaleDateString('ko-KR')}</td>
          </tr>`;
        })
        .join('');
    };

    /** 선택 표시만 바꾼다 (행을 다시 만들면 더블클릭이 끊긴다) */
    const updateSelection = () => {
      tbody.querySelectorAll<HTMLElement>('tr[data-id]').forEach((tr) => tr.classList.toggle('selected', selected.has(tr.dataset.id!)));
      unlinkBtn.hidden = !(isCollection(node) && selected.size);
    };

    const render = () => {
      renderTree();
      renderTable();
    };

    const reload = async () => {
      [items, collections] = await Promise.all([api.listLibrary(), api.listCollections()]);
      if (node !== 'all' && node !== 'unfiled' && !isCollection(node)) node = 'all';
      const ids = new Set(items.map((i) => i.doc.id));
      selected = new Set([...selected].filter((id) => ids.has(id)));
      render();
    };

    // ---- 표 조작 ----
    thead.addEventListener('click', (e) => {
      const key = (e.target as HTMLElement).closest<HTMLElement>('th')?.dataset.sort as SortKey | undefined;
      if (!key) return;
      sort = sort.key === key ? { key, dir: sort.dir === 1 ? -1 : 1 } : { key, dir: key === 'added' || key === 'year' ? -1 : 1 };
      renderTable();
    });
    searchEl.addEventListener('input', renderTable);
    papersOnlyEl.addEventListener('change', renderTable);

    tbody.addEventListener('click', (e) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>('tr[data-id]')?.dataset.id;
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

    tbody.addEventListener('dblclick', async (e) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>('tr[data-id]')?.dataset.id;
      const item = items.find((i) => i.doc.id === id);
      if (!item) return;
      try {
        await ctx.openPath(item.doc.path);
      } catch {
        alert(`파일을 찾을 수 없습니다.\n${item.doc.path}\n\n파일을 옮겼다면 새 위치에서 한 번 열어 주세요. 하이라이트·서지는 그대로 연결됩니다.`);
      }
    });

    tbody.addEventListener('dragstart', (e) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>('tr[data-id]')?.dataset.id;
      if (!id) return;
      if (!selected.has(id)) {
        selected = new Set([id]);
        anchor = id;
        updateSelection();
      }
      e.dataTransfer!.setData(DRAG_TYPE, JSON.stringify([...selected]));
      e.dataTransfer!.effectAllowed = 'copy';
    });

    const unlink = async () => {
      if (!isCollection(node) || !selected.size) return;
      await api.removeFromCollection(node, [...selected]);
      selected.clear();
      await reload();
    };
    unlinkBtn.addEventListener('click', unlink);
    document.addEventListener('keydown', (e) => {
      if (document.body.dataset.view !== 'home' || document.querySelector('dialog[open]')) return;
      if (e.key === 'Delete' && e.target === document.body) void unlink();
      if (e.key === 'a' && e.ctrlKey && e.target === document.body) {
        e.preventDefault();
        selected = new Set(visible.map((r) => r.item.doc.id));
        updateSelection();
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
      alert('왼쪽에서 컬렉션을 먼저 고르세요.');
      return false;
    };

    document.querySelector('[data-lib=new]')!.addEventListener('click', () => void createCollection(null));
    document.querySelector('[data-lib=sub]')!.addEventListener('click', () => needCollection() && void createCollection(node));
    document.querySelector('[data-lib=rename]')!.addEventListener('click', () => needCollection() && void renameCollection(node));
    document.querySelector('[data-lib=delete]')!.addEventListener('click', async () => {
      if (!needCollection()) return;
      const c = collections.find((x) => x.id === node)!;
      const hasKids = collections.some((x) => x.parentId === c.id);
      if (!confirm(`"${c.name}" 컬렉션${hasKids ? '과 하위 컬렉션' : ''}을 삭제할까요?\nPDF 파일과 하이라이트는 지워지지 않습니다.`)) return;
      await api.deleteCollection(c.id);
      node = 'all';
      await reload();
    });

    bus.on('document:closed', () => void reload());
    bus.on('library:changed', () => void reload());
    void reload();
  },
};
