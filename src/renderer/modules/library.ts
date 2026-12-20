// 라이브러리 (홈 화면): 왼쪽 컬렉션 트리, 가운데 논문 목록(표) 또는 카드.
// 정렬·검색(메모·하이라이트 포함)·끌어다 분류·우클릭 메뉴·더블클릭으로 열기.
import { formatAuthor, shortAuthors } from '../../shared/paper';
import { FOLDER_ADD_BLOCKED, FOLDER_REMOVE_BLOCKED, type CollectionFolder } from '../../shared/folders';
import type { TranslationBrief } from '../../shared/translation';
import type { Collection, LibraryItem, ReadStatus } from '../../shared/types';
import { reasonOf } from '../pdf-copy';
import { appAlert, appConfirm, appConfirmCheck, askText, escapeHtml, toast } from '../ui';
import type { RendererContext, RendererModule } from './types';

type SortKey = 'author' | 'year' | 'title' | 'journal' | 'added' | 'index' | 'star' | 'status' | 'progress' | 'tr';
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
  tr: string;
}

type TrState = TranslationBrief['state'] | 'none';
/**
 * 번역 여부를 표시할 논문의 상태: 한국어가 아닌 논문만 (한글 논문·일반 문서·언어를 모르는 문서는 null).
 * 언어를 아직 몰라도 번역이 있으면 한국어가 아닌 논문이므로 표시한다.
 */
const trState = (it: LibraryItem): TrState | null => {
  if (!it.paper?.isPaper || it.language === 'ko') return null;
  return it.translation?.state ?? (it.language === 'foreign' ? 'none' : null);
};
/** 정렬 순서: 번역 안 됨 → 할 일이 있는 것(확인·실패·파일 없음·멈춤) → 하는 중 → 번역됨 */
const TR_ORDER: Record<TrState, string> = { none: '1', review: '2', failed: '3', missing: '4', stopped: '5', waiting: '6', glossary: '7', running: '8', done: '9' };
/** 거르기 묶음 */
const TR_GROUP = (s: TrState) => (s === 'none' || s === 'done' ? s : 'partial');
const trHtml = (it: LibraryItem) => {
  const s = trState(it);
  if (!s) return '';
  const n = it.translation?.totalPages ? ` ${it.translation.donePages}/${it.translation.totalPages}쪽` : '';
  const labels: Record<TrState, [string, string]> = {
    none: ['번역 안 됨', '눌러서 논문을 열고 번역본 만들기 (바로 시작하지 않고, 예상 시간·사용량을 먼저 보여 줍니다)'],
    waiting: ['번역 대기', '맡겨 둔 번역입니다. 앞의 논문이 끝나면 저절로 시작합니다. 눌러서 열기'],
    glossary: ['용어집 만드는 중', '다른 논문을 보아도 계속됩니다. 눌러서 열기'],
    review: ['용어집 확인 필요', '용어집이 다 됐습니다. 눌러서 확인하면 번역을 시작할 수 있습니다 (저절로 시작하지 않음)'],
    failed: [`번역 실패${n}`, '눌러서 이유를 보고 다시 시도하기 (번역한 쪽은 저장돼 있고, 바로 시작하지 않습니다)'],
    running: [it.translation?.totalPages ? `번역 중${n}` : '번역 준비 중', '눌러서 진행 상황과 지금까지 번역된 쪽 보기'],
    stopped: [`번역 멈춤${n}`, '번역하다 멈췄습니다. 눌러서 열고 이어서 번역하기 (바로 시작하지 않습니다)'],
    missing: ['번역 파일 없음', '번역은 했지만 번역본 파일이 없어졌습니다. 누르면 저장된 번역으로 다시 만듭니다 (사용량이 들지 않음)'],
    done: ['✓ 번역됨', '눌러서 원문과 한국어 번역본을 나란히 보기'],
  };
  const [label, title] = labels[s];
  return `<button type="button" class="tr-tag t-${s}" data-tr="${it.doc.id}" title="${title}">${label}</button>`;
};

/** 폴더 컬렉션의 상태: 왼쪽 목록의 짧은 표시와 컬렉션 위의 설명 */
const folderStatus = (f: CollectionFolder): { tag: string; text: string; bad: boolean } => {
  const keep = '컬렉션의 문서는 그대로 두었어요.';
  switch (f.state) {
    case 'reading':
      return { tag: f.total ? `${f.done}/${f.total}` : '읽는 중', text: f.total ? `읽는 중 ${f.done}/${f.total} (다른 일을 하셔도 돼요)` : '폴더를 읽는 중…', bad: false };
    case 'missing':
      return { tag: '⚠ 폴더 없음', text: `폴더를 찾을 수 없음. ${keep} 드라이브를 연결하면 저절로 다시 맞춰요.`, bad: true };
    case 'empty':
      return { tag: '⚠ 확인 필요', text: `폴더가 비어 보임. ${keep}`, bad: true };
    case 'toobig':
      return { tag: '⚠ 너무 큼', text: `폴더가 너무 커서 맞추지 않았어요 (PDF 3,000개까지). ${keep}`, bad: true };
    case 'error':
      return { tag: '⚠ 오류', text: '폴더를 맞추지 못했어요. [지금 다시 읽기]를 눌러 보세요.', bad: true };
    default:
      return { tag: 'PC 폴더', text: '', bad: false };
  }
};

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
    tr: TR_ORDER[trState(item)!] ?? '',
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
/** 제목 옆 작은 표시: 메모 수, MD를 못 만든 이유 (번역 여부는 따로 칸이 있다) */
const extrasHtml = (it: LibraryItem) =>
  (it.annotationCount ? `<span class="mini-tag" title="하이라이트·메모">✎ ${it.annotationCount}</span>` : '') +
  (it.markdown?.status === 'notext'
    ? '<span class="mini-tag warn" title="글자가 없는 PDF(스캔 등)라 비교용 MD를 만들지 못했습니다">MD 글자 없음</span>'
    : it.markdown?.status === 'error'
      ? `<span class="mini-tag warn" title="${escapeHtml(it.markdown.error || 'MD를 만들지 못했습니다')}">MD 실패</span>`
      : '');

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
    const trFilterEl = document.getElementById('lib-tr-filter') as HTMLSelectElement;
    const starBtn = (it: LibraryItem) =>
      `<button class="star-btn${it.doc.starred ? ' on' : ''}" data-star="${it.doc.id}" title="${it.doc.starred ? '중요 표시 끄기' : '중요 표시'}">${it.doc.starred ? '★' : '☆'}</button>`;
    const unlinkBtn = document.getElementById('lib-unlink') as HTMLButtonElement;
    const deleteBtn = document.getElementById('lib-delete') as HTMLButtonElement;
    const compareBtn = document.getElementById('lib-compare') as HTMLButtonElement;
    /** [여러 논문 질문] 버튼: 고른 논문 → 그 논문들, 컬렉션 안에서 안 고르면 → 컬렉션 전체, 그 밖에는 저장한 표 열기 */
    const compareTarget = (): { docIds?: string[]; title?: string; label: string } => {
      if (selected.size) return { docIds: [...selected], label: `💬 선택한 논문에 질문 (${selected.size})` };
      if (isCollection(node)) {
        const ids = visible.map((r) => r.item.doc.id);
        return { docIds: ids, title: `${collName(node)} (${new Date().toLocaleDateString('ko-KR')})`, label: `💬 이 컬렉션 전체에 질문 (${ids.length})` };
      }
      return { label: '💬 여러 논문 질문' };
    };
    const updateCompareBtn = () => {
      compareBtn.textContent = compareTarget().label;
    };
    compareBtn.addEventListener('click', () => {
      const t = compareTarget();
      if (t.docIds && !t.docIds.length) return void appAlert('이 컬렉션에 논문이 없습니다.');
      bus.emit('compare:open', { docIds: t.docIds, title: t.title });
    });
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
    /** 중복 의심: 문서 id → 묶음 번호 (같은 번호끼리 같은 논문 의심) */
    let dupOf = new Map<string, number>();
    /** PDF가 제자리에 없는 문서 */
    let missing = new Set<string>();

    const isCollection = (id: string) => collections.some((c) => c.id === id);
    const folderOf = (id: string) => collections.find((c) => c.id === id)?.folder ?? null;
    const collName = (id: string) => collections.find((c) => c.id === id)?.name ?? '';
    const collPath = (id: string): string => {
      const names: string[] = [];
      for (let c = collections.find((x) => x.id === id), g = 0; c && g < 20; c = c.parentId ? collections.find((x) => x.id === c!.parentId) : undefined, g++) names.unshift(c.name);
      return names.join(' / ');
    };
    /** 컬렉션 트리 순서 (칩을 늘 같은 순서로 보여 주려고) */
    let treeOrder = new Map<string, number>();

    // ---- 컬렉션 칩: 이 문서가 속한 컬렉션마다 버튼 하나. 누르면 그 컬렉션으로 간다 ----
    /** "+N"을 눌러 칩을 모두 펼친 문서 */
    const expandedChips = new Set<string>();
    const collChipsHtml = (it: LibraryItem, max: number) => {
      const ids = it.collectionIds.filter(isCollection).sort((a, b) => (treeOrder.get(a) ?? 0) - (treeOrder.get(b) ?? 0));
      if (!ids.length) return '';
      const all = expandedChips.has(it.doc.id);
      const shown = all || ids.length <= max ? ids : ids.slice(0, max - 1);
      const rest = ids.length - shown.length;
      return (
        `<span class="coll-chips">` +
        shown
          .map((cid) => `<button type="button" class="coll-chip${cid === node ? ' here' : ''}" data-goto="${cid}" title="${escapeHtml(collPath(cid))} 컬렉션 보기">${escapeHtml(collName(cid))}</button>`)
          .join('') +
        (rest ? `<button type="button" class="coll-chip more" data-chips-more="${it.doc.id}" title="${escapeHtml(ids.slice(shown.length).map(collPath).join(', '))}">+${rest}</button>` : '') +
        `</span>`
      );
    };

    // ---- 트리 ----
    const renderTree = () => {
      const count = (id: string) => items.filter((i) => i.collectionIds.includes(id)).length;
      const nodeHtml = (id: string, name: string, n: number, extra = '', tag = '') =>
        `<div class="node${node === id ? ' selected' : ''}" data-node="${id}" ${extra}><span class="name">${escapeHtml(name)}</span>${tag}<span class="count">${n}</span></div>`;
      const branch = (parentId: string | null): string => {
        const kids = collections.filter((c) => c.parentId === parentId);
        if (!kids.length) return '';
        return `<ul>${kids
          .map((c) => {
            if (!c.folder) return `<li>${nodeHtml(c.id, `📁 ${c.name}`, count(c.id), 'data-coll="1"')}${branch(c.id)}</li>`;
            const st = folderStatus(c.folder);
            const tip = escapeHtml([`연결된 폴더: ${c.folder.path}`, st.text].filter(Boolean).join('\n'));
            return `<li>${nodeHtml(c.id, `📂 ${c.name}`, count(c.id), `data-coll="1" title="${tip}"`, `<span class="pc-tag${st.bad ? ' warn' : ''}">${st.tag}</span>`)}${branch(c.id)}</li>`;
          })
          .join('')}</ul>`;
      };
      treeEl.innerHTML =
        `<li>${nodeHtml('all', '📚 전체', items.length)}</li>` +
        `<li>${nodeHtml('unfiled', '📄 미분류', items.filter((i) => !i.collectionIds.length).length)}</li>` +
        (dupOf.size ? `<li>${nodeHtml('dups', '⚠ 중복 의심', dupOf.size, 'title="같은 논문으로 보이는 항목 (DOI 또는 제목·제1저자·연도가 같음)"')}</li>` : '') +
        branch(null).replace(/^<ul>|<\/ul>$/g, '');
    };

    // ---- 폴더 컬렉션: 컬렉션 위의 폴더 표시 ----
    const folderBar = document.getElementById('lib-folder')!;
    const renderFolderBar = () => {
      const f = folderOf(node);
      folderBar.hidden = !f;
      if (!f) return void (folderBar.innerHTML = '');
      const st = folderStatus(f);
      folderBar.classList.toggle('warn', st.bad);
      const b = (act: string, label: string, primary = false) => `<button type="button" data-folder="${act}"${primary ? ' class="primary"' : ''}>${label}</button>`;
      folderBar.innerHTML =
        `<span class="lf-path" title="${escapeHtml(f.path)}">📂 ${escapeHtml(f.path)}</span><span class="lf-sub">${f.includeSub ? '하위 폴더 포함' : '하위 폴더 빼고'}</span>` +
        (st.text ? `<span class="lf-state">${escapeHtml(st.text)}</span>` : '') +
        (f.unread.length ? `<button type="button" class="link-btn" data-folder="unread">읽지 못한 파일 ${f.unread.length}개</button>` : '') +
        '<span class="spacer"></span>' +
        (f.state === 'empty' ? b('empty', '정말 비웠어요…', true) : f.state === 'missing' || f.state === 'toobig' ? b('link', '다시 연결…', true) : b('open', '폴더 열기')) +
        b('rescan', '지금 다시 읽기') +
        b('unlink', '연결 끊기');
    };
    folderBar.addEventListener('click', (e) => {
      const action = (e.target as HTMLElement).closest<HTMLElement>('[data-folder]')?.dataset.folder;
      if (action && folderOf(node)) bus.emit('folder:action', { action: action as 'link', collectionId: node });
    });
    api.onCollectionFolderEvent((e) => {
      const c = collections.find((x) => x.id === e.collectionId);
      if (!c?.folder) return;
      c.folder = e.folder;
      renderTree();
      if (node === c.id) renderFolderBar();
    });
    /** 새로 만든 컬렉션은 목록 맨 끝에 놓이므로, 컬렉션이 많아도 바로 보이게 스크롤한다 */
    const revealNode = (id: string) => treeEl.querySelector(`[data-node="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
    bus.on('library:select', ({ collectionId }) => {
      node = collectionId;
      selected.clear();
      void reload().then(() => revealNode(collectionId));
    });

    // ---- 목록·카드 ----
    const computeRows = () => {
      const q = searchEl.value.trim().toLowerCase();
      let rows = items
        .filter((i) => node === 'all' || (node === 'unfiled' ? !i.collectionIds.length : node === 'dups' ? dupOf.has(i.doc.id) : i.collectionIds.includes(node)))
        .filter((i) => !papersOnlyEl.checked || i.paper?.isPaper)
        .filter((i) => !starredOnlyEl.checked || i.doc.starred)
        .filter((i) => {
          const s = trState(i);
          return !trFilterEl.value || (!!s && TR_GROUP(s) === trFilterEl.value);
        })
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
      // 중복 의심 보기: 같은 논문으로 보이는 것끼리 붙여 둔다
      if (node === 'dups') rows.sort((a, b) => (dupOf.get(a.item.doc.id) ?? 0) - (dupOf.get(b.item.doc.id) ?? 0));
      return rows;
    };
    const dupTag = (id: string) =>
      dupOf.has(id) ? '<span class="mini-tag warn" title="같은 논문으로 보이는 항목이 더 있습니다 (왼쪽 ⚠ 중복 의심)">중복 의심</span>' : '';

    const missingTag = (id: string) =>
      missing.has(id) ? '<span class="mini-tag warn missing-tag" title="기록된 위치에 PDF가 없습니다. 파일을 되돌리거나 드라이브를 연결하거나, 옮긴 파일을 한 번 열면 다시 이어집니다. 메모와 하이라이트는 그대로입니다">파일 없음</span>' : '';
    /** PDF가 없는 문서를 뒤에서 확인해, 달라졌을 때만 다시 그린다 */
    const checkMissing = async () => {
      const now = new Set(await api.missingDocuments());
      if (now.size === missing.size && [...now].every((id) => missing.has(id))) return;
      missing = now;
      renderMain();
    };

    const emptyText = () => (items.length ? '조건에 맞는 문서가 없습니다.' : '');

    const renderList = (rows: Row[]) => {
      thead.querySelectorAll<HTMLElement>('th').forEach((th) => {
        th.classList.toggle('asc', th.dataset.sort === sort.key && sort.dir === 1);
        th.classList.toggle('desc', th.dataset.sort === sort.key && sort.dir === -1);
      });
      if (!rows.length) {
        tbody.innerHTML = items.length ? `<tr><td class="empty" colspan="11">${emptyText()}</td></tr>` : '';
        return;
      }
      tbody.innerHTML = rows
        .map((r) => {
          const id = r.item.doc.id;
          const tag = r.item.paper?.isPaper ? '' : '<span class="tag-doc" title="논문이 아닌 일반 문서 (서지 없음)">문서</span>';
          return `<tr draggable="true" data-id="${id}" class="${selected.has(id) ? 'selected' : ''}${r.item.doc.starred ? ' starred' : ''}" title="${escapeHtml(r.item.doc.path)}">
            <td class="star-cell">${starBtn(r.item)}</td>
            <td class="status-cell">${statusHtml(r.item)}</td>
            <td>${escapeHtml(r.author)}</td>
            <td>${escapeHtml(r.year)}</td>
            <td class="title">${tag}${escapeHtml(r.title)}${missingTag(id)}${extrasHtml(r.item)}${dupTag(id)}</td>
            <td class="tr-cell tr-col">${trHtml(r.item)}</td>
            <td>${escapeHtml(r.journal)}</td>
            <td class="coll-cell">${collChipsHtml(r.item, 3)}</td>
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
          const tags = collChipsHtml(it, 5);
          const preview = it.preview
            .map(
              (p) => `<li style="--c:${p.color}" class="${p.note ? 'is-note' : ''}">
                <span class="pv-text">${p.note ? `✎ ${escapeHtml(p.note)}` : `“${escapeHtml(p.text)}”`}</span>${p.ko ? `<span class="pv-ko">${escapeHtml(p.ko)}</span>` : ''}</li>`,
            )
            .join('');
          return `<article class="paper-card${selected.has(id) ? ' selected' : ''}${it.doc.starred ? ' starred' : ''}" draggable="true" data-id="${id}" title="${escapeHtml(it.doc.path)}">
            ${starBtn(it)}
            <h3>${it.paper?.isPaper ? '' : '<span class="tag-doc" title="논문이 아닌 일반 문서 (서지 없음)">문서</span>'}${escapeHtml(r.title)}</h3>
            ${byline ? `<p class="byline">${escapeHtml(byline)}</p>` : ''}
            ${r.journal ? `<p class="journal">${escapeHtml(r.journal)}</p>` : ''}
            <div class="card-meta">${missingTag(id)}${statusHtml(it)}${progressHtml(it)}${trHtml(it)}</div>
            ${it.paper?.isPaper && hasIndexLists && it.paper.indexing.length ? `<div class="idx-badges">${indexHtml(it)}</div>` : ''}
            ${tags ? `<div class="coll-tags">${tags}</div>` : ''}
            <p class="ann-count">하이라이트 ${it.annotationCount - it.noteCount} · 메모 ${it.noteCount}</p>
            ${preview ? `<ul class="preview">${preview}</ul>` : '<p class="preview-empty">아직 하이라이트·메모가 없습니다.</p>'}
          </article>`;
        })
        .join('');
    };

    const renderMain = () => {
      // 한국어가 아닌 논문이 없으면 번역 칸·거르기를 숨긴다 (숨은 거르기가 계속 걸려 있지 않게 푼다)
      const hasForeign = items.some((i) => trState(i));
      trFilterEl.hidden = !hasForeign;
      if (!hasForeign) trFilterEl.value = '';
      document.getElementById('lib-table')!.classList.toggle('no-tr', !hasForeign);
      visible = computeRows();
      titleEl.textContent =
        node === 'all' ? '전체' : node === 'unfiled' ? '미분류' : node === 'dups' ? '중복 의심' : (collName(node) || '전체');
      countEl.textContent = `${visible.length}개`;
      renderFolderBar();
      unlinkBtn.hidden = !(isCollection(node) && selected.size);
      deleteBtn.hidden = !selected.size;
      updateCompareBtn();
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
      deleteBtn.hidden = !selected.size;
      updateCompareBtn();
    };

    const render = () => {
      renderTree();
      renderMain();
    };

    const reload = async () => {
      let lists: unknown[];
      let groups: Awaited<ReturnType<typeof api.duplicateGroups>>;
      [items, collections, lists, groups] = await Promise.all([api.listLibrary(), api.listCollections(), api.listJournalLists(), api.duplicateGroups()]);
      dupOf = new Map(groups.flatMap((g, gi) => g.docIds.map((id) => [id, gi] as [string, number])));
      hasIndexLists = lists.length > 0;
      treeOrder = new Map();
      const walk = (parentId: string | null) =>
        collections.filter((c) => c.parentId === parentId).forEach((c) => (treeOrder.set(c.id, treeOrder.size), walk(c.id)));
      walk(null);
      if (node !== 'all' && node !== 'unfiled' && !(node === 'dups' && dupOf.size) && !isCollection(node)) node = 'all';
      const ids = new Set(items.map((i) => i.doc.id));
      selected = new Set([...selected].filter((id) => ids.has(id)));
      render();
      void checkMissing().catch((err) => console.warn('[library] 파일 확인 실패', err));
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
    trFilterEl.addEventListener('change', renderMain);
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
    /** 문서 열기. 열렸으면 true */
    const openItem = async (id: string): Promise<boolean> => {
      const item = items.find((i) => i.doc.id === id);
      if (!item) return false;
      try {
        await ctx.openPath(item.doc.path);
        return true;
      } catch (err) {
        // 파일은 있는데 열리지 않은 것이면 이유를 알린다 (아무 반응이 없으면 눌리지 않은 것처럼 보인다)
        const failed = (e: unknown) => {
          console.error('[library] 논문 열기 실패', e);
          void appAlert(`${item.doc.path}\n\n이유: ${reasonOf(e)}\n\n파일은 그대로 있습니다. 앱을 껐다가 다시 켠 뒤 열어 보세요.`, 'PDF를 열 수 없습니다');
          return false;
        };
        // 기록된 위치에 없으면 같은 내용의 파일을 가까운 곳(번호 없는 이름·논문 폴더)에서 찾아 본다
        const moved = await api.relocateDocument(id).catch(() => null);
        if (moved?.path === item.doc.path) return failed(err);
        if (moved) {
          await reload();
          return ctx.openPath(moved.path).then(() => true, failed);
        }
        void appAlert(`${item.doc.path}\n\n파일을 옮겼다면 새 위치에서 한 번 열어 주세요. 하이라이트·서지는 그대로 연결됩니다.`, '파일을 찾을 수 없습니다');
        return false;
      }
    };
    /** 번역 표시를 눌렀을 때: 논문을 열고, 번역본이 있으면 나란히 보기. 다 되지 않았으면 번역 창도 (시작은 거기서 확인한 뒤에만) */
    const showTranslation = async (id: string) => {
      const item = items.find((i) => i.doc.id === id);
      const s = item && trState(item);
      if (s && (await openItem(id))) bus.emit('translation:show', { docId: id, dialog: s !== 'done' && s !== 'missing' });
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
      // 컬렉션 칩: 누르면 그 컬렉션으로 가고, "+N"은 이 문서의 칩을 모두 펼친다 (행 선택·열기는 하지 않음)
      container.addEventListener(
        'click',
        (e) => {
          const t = e.target as HTMLElement;
          const go = t.closest<HTMLElement>('[data-goto]')?.dataset.goto;
          const more = t.closest<HTMLElement>('[data-chips-more]')?.dataset.chipsMore;
          const tr = t.closest<HTMLElement>('[data-tr]')?.dataset.tr;
          if (!go && !more && !tr) return;
          e.stopPropagation();
          if (tr) {
            void showTranslation(tr);
          } else if (more) {
            expandedChips.add(more);
            renderMain();
          } else if (go && isCollection(go)) {
            node = go;
            selected.clear();
            render();
          }
        },
        true,
      );
      container.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('[data-star], [data-goto], [data-chips-more], [data-tr]')) e.stopImmediatePropagation();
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
      const { kept } = await api.removeFromCollection(node, [...selected]);
      if (!kept) selected.clear();
      await reload();
      if (kept) await appAlert(FOLDER_REMOVE_BLOCKED, `${kept}개는 뺄 수 없어요`);
    };
    unlinkBtn.addEventListener('click', unlink);

    // ---- 라이브러리에서 삭제 ----
    // 기록(하이라이트·메모·대화·번역)은 남기고 목록에서만 숨긴다 → 되돌리기(알림 버튼·Ctrl+Z), 같은 PDF를 다시 넣어도 되살아남.
    /** 마지막으로 지운 묶음 (Ctrl+Z로 되살림) */
    let lastDeleted: { ids: string[]; trashed: number } | null = null;
    const restoreDeleted = async () => {
      const d = lastDeleted;
      if (!d) return;
      lastDeleted = null;
      await api.restoreDocuments(d.ids);
      await reload();
      toast({
        title: `${d.ids.length}개를 되살렸습니다`,
        text: d.trashed ? 'PDF 파일은 Windows 휴지통에서 "복원"하면 다시 열 수 있어요.' : '하이라이트·메모·컬렉션도 그대로입니다.',
        kind: 'ok',
      });
    };
    const deleteSelected = async () => {
      const ids = [...selected];
      const sel = items.filter((i) => ids.includes(i.doc.id));
      if (!sel.length) return;
      const notes = sel.reduce((n, i) => n + i.noteCount, 0);
      const hls = sel.reduce((n, i) => n + i.annotationCount - i.noteCount, 0);
      const kos = sel.filter((i) => i.translation?.donePages).length;
      const what = sel.length === 1 ? `"${toRow(sel[0]).title}"` : `${sel.length}개 문서`;
      const msg =
        `${what}를 라이브러리에서 삭제할까요?\n` +
        `딸린 기록: 메모 ${notes}개 · 하이라이트 ${hls}개${kos ? ` · 번역본 ${kos}개` : ''}\n` +
        `기록은 바로 지우지 않습니다. 삭제 뒤 [되돌리기](Ctrl+Z)를 누르거나, 같은 PDF를 다시 넣으면 되살아납니다.\n` +
        (sel.some((i) => i.collectionIds.some(folderOf))
          ? '연결된 폴더에 있는 PDF는 파일이 남아 있어도 라이브러리에 저절로 되살아나지 않습니다.'
          : `컬렉션에서만 빼려면 취소하고 "컬렉션에서 빼기"를 쓰세요.`);
      const r = await appConfirmCheck(msg, {
        title: '라이브러리에서 삭제',
        ok: '삭제',
        danger: true,
        check: { label: `PDF 파일도 Windows 휴지통으로 보내기${kos ? ' (번역본 파일 포함)' : ''}`, checked: false },
      });
      if (!r) return;
      const res = await api.deleteDocuments(ids, { trashFiles: r.checked });
      lastDeleted = { ids, trashed: res.trashed };
      selected.clear();
      await reload();
      toast({
        title: `${res.deleted}개를 라이브러리에서 삭제했습니다`,
        text: res.failed.length
          ? `휴지통으로 못 보낸 파일: ${res.failed.join(', ')} (다른 프로그램이 열고 있을 수 있어요)`
          : res.trashed
            ? `파일 ${res.trashed}개를 휴지통으로 보냈습니다.`
            : 'PDF 파일은 그대로 있습니다.',
        kind: res.failed.length ? 'warn' : 'info',
        actions: [{ label: '되돌리기 (Ctrl+Z)', primary: true, run: () => void restoreDeleted() }],
        timeout: 12000,
      });
    };
    deleteBtn.addEventListener('click', () => void deleteSelected());

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hideMenu();
      if (document.body.dataset.view !== 'home' || document.querySelector('dialog[open]')) return;
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
      if (!typing && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && lastDeleted) {
        e.preventDefault();
        void restoreDeleted();
        return;
      }
      // Delete: 컬렉션 안에서는 이 컬렉션에서 빼기, 전체·미분류에서는 라이브러리에서 삭제(확인 창을 거침)
      if (e.key === 'Delete' && e.target === document.body) void (isCollection(node) ? unlink() : deleteSelected());
      if (e.key === 'a' && e.ctrlKey && e.target === document.body) {
        e.preventDefault();
        selected = new Set(visible.map((r) => r.item.doc.id));
        updateSelection();
      }
    });

    // ---- 우클릭 메뉴 ----
    const hideMenu = () => (menu.hidden = true);
    /**
     * 메뉴와 하위 메뉴를 실제 크기를 재서 창 안에 놓는다. 하위 메뉴가 길면 위로 올리고, 창보다 길 때만 스크롤한다.
     * (예전에는 하위 메뉴가 창 아래로 잘리는데도 스크롤이 생기지 않아, 맨 끝에 놓이는 새 컬렉션을 고를 수 없었다)
     */
    const placeMenu = (x: number, y: number) => {
      const pad = 8;
      const { innerWidth: w, innerHeight: h } = window;
      menu.hidden = false;
      // 글자 크기 설정은 메뉴를 확대·축소(zoom)한다: 잰 값은 화면 기준, style에 넣는 값은 확대하기 전 기준
      const zoom = (menu as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom ?? 1;
      const box = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(pad, Math.min(x, w - box.width - pad)) / zoom}px`;
      menu.style.top = `${Math.max(pad, Math.min(y, h - box.height - pad)) / zoom}px`;
      const sub = menu.querySelector<HTMLElement>('.submenu');
      if (!sub) return;
      const maxHeight = `max-height:${(h - pad * 2) / zoom}px`;
      sub.style.cssText = `display:block;visibility:hidden;${maxHeight}`; // 재는 동안만 펼친다
      const item = sub.parentElement!.getBoundingClientRect();
      const size = sub.getBoundingClientRect();
      menu.classList.toggle('flip', item.right + size.width + pad > w && item.left - size.width >= pad);
      const top = Math.max(pad, Math.min(item.top - 4, h - size.height - pad));
      sub.style.cssText = `top:${(top - item.top) / zoom}px;${maxHeight}`;
    };
    /** 컬렉션에 들어 있는지 표시. 메뉴를 다시 만들지 않고 이것만 고쳐, 누른 뒤에도 스크롤한 자리가 그대로다 */
    const markMenu = () => {
      const sel = items.filter((i) => selected.has(i.doc.id));
      for (const li of menu.querySelectorAll<HTMLElement>('[data-menu=toggle]')) {
        const n = sel.filter((i) => i.collectionIds.includes(li.dataset.collId!)).length;
        const all = n > 0 && n === sel.length;
        li.dataset.in = all ? '1' : '0';
        li.querySelector('.chk')!.textContent = all ? '☑' : n ? '▣' : '☐';
      }
    };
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
          if (c.folder)
            return `<li class="disabled" style="padding-left:${10 + depth(c) * 14}px" title="${escapeHtml(FOLDER_ADD_BLOCKED)}"><span class="chk">📂</span>${escapeHtml(c.name)} (PC 폴더)</li>`;
          return `<li data-menu="toggle" data-coll-id="${c.id}" style="padding-left:${10 + depth(c) * 14}px">
            <span class="chk"></span>${escapeHtml(c.name)}</li>`;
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
        ${node === 'dups' && ids.length >= 2 ? '<li data-menu="not-dup" title="서로 다른 논문이라고 표시합니다. 다시 중복으로 묻지 않습니다">다른 논문임 (중복 아님)</li>' : ''}
        ${isCollection(node) ? `<li data-menu="unlink">"${escapeHtml(collName(node))}"에서 빼기</li>` : ''}
        ${ids.length === 1 ? '<li class="sep"></li><li data-menu="print">🖨 인쇄…</li><li data-menu="reveal">파일 위치 보기</li>' : ''}
        <li class="sep"></li>
        <li data-menu="compare">💬 선택한 논문에 질문${ids.length > 1 ? ` (${ids.length})` : ''}…</li>
        <li class="sep"></li>
        <li data-menu="delete" class="danger">🗑 라이브러리에서 삭제${ids.length > 1 ? ` (${ids.length}개)` : ''}…</li>`;
      markMenu();
      placeMenu(x, y);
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
        await reload();
        markMenu();
        return;
      }
      hideMenu();
      if (act === 'open' && ids[0]) await openItem(ids[0]);
      else if (act === 'star') await toggleStar(ids, !items.filter((i) => ids.includes(i.doc.id)).every((i) => i.doc.starred));
      else if (act === 'unlink') await unlink();
      else if (act === 'delete') await deleteSelected();
      else if (act === 'compare') bus.emit('compare:open', { docIds: ids });
      else if (act === 'not-dup') {
        await api.dismissDuplicate(ids);
        await reload();
      }
      else if (act === 'st-done') await setStatus(ids, 'done');
      else if (act === 'st-reading') await setStatus(ids, 'reading');
      else if (act === 'st-new') await setStatus(ids, '');
      else if (act === 'new') {
        const name = await askText({ title: '새 컬렉션 이름', placeholder: '예: 학위논문 선행연구' });
        if (!name) return;
        const c = await api.createCollection(name, null);
        await api.addToCollection(c.id, ids);
        await reload();
        revealNode(c.id);
      } else if (act === 'print') {
        bus.emit('print:open', { docId: ids[0] });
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
      if (folderOf(n.dataset.node!)) return void appAlert(FOLDER_ADD_BLOCKED, `"${collName(n.dataset.node!)}"에는 끌어다 넣을 수 없어요`);
      await api.addToCollection(n.dataset.node!, JSON.parse(raw) as string[]);
      await reload();
    });

    const createCollection = async (parentId: string | null) => {
      const name = await askText({ title: parentId ? '하위 컬렉션 이름' : '새 컬렉션 이름', placeholder: '예: 학위논문 선행연구' });
      if (!name) return;
      const c = await api.createCollection(name, parentId);
      node = c.id;
      await reload();
      revealNode(c.id);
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
    document.querySelector('[data-lib=folder]')!.addEventListener('click', () => bus.emit('folder:action', { action: 'link', collectionId: null }));
    document.querySelector('[data-lib=delete]')!.addEventListener('click', () => needCollection() && void deleteCollection(node));
    const deleteCollection = async (id: string) => {
      const c = collections.find((x) => x.id === id);
      if (!c) return;
      const hasKids = collections.some((x) => x.parentId === c.id);
      if (!(await appConfirm(`"${c.name}" 컬렉션${hasKids ? '과 하위 컬렉션' : ''}을 삭제할까요?\n${c.folder ? '연결된 PC 폴더와 ' : ''}PDF 파일과 하이라이트는 지워지지 않습니다.`, { ok: '삭제', danger: true }))) return;
      await api.deleteCollection(c.id);
      if (node === c.id) node = 'all';
      await reload();
    };

    // 컬렉션 우클릭 메뉴. 동작은 메뉴를 띄운 컬렉션에 적용한다 (보고 있는 컬렉션과 다를 수 있음)
    treeEl.addEventListener('contextmenu', (e) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>('[data-coll]')?.dataset.node;
      const c = collections.find((x) => x.id === id);
      if (!c) return;
      e.preventDefault();
      const li = (act: string, label: string, cls = '') => `<li data-cm="${act}" data-cid="${c.id}"${cls ? ` class="${cls}"` : ''}>${label}</li>`;
      const lost = c.folder?.state === 'missing' || c.folder?.state === 'toobig';
      menu.innerHTML =
        (c.folder
          ? li('open', '📂 폴더 열기') + li('rescan', '지금 다시 읽기') + li('link', lost ? '다시 연결…' : '다른 폴더로 바꾸기…') + li('unlink', '연결 끊기…')
          : li('link', '📂 폴더 연결…')) +
        '<li class="sep"></li>' +
        li('sub', '하위 컬렉션 추가…') +
        li('rename', '이름 변경…') +
        li('delete', '컬렉션 삭제…', 'danger');
      placeMenu(e.clientX, e.clientY);
    });
    menu.addEventListener('click', (e) => {
      const li = (e.target as HTMLElement).closest<HTMLElement>('[data-cm]');
      if (!li) return;
      hideMenu();
      const id = li.dataset.cid!;
      const act = li.dataset.cm!;
      if (act === 'sub') void createCollection(id);
      else if (act === 'rename') void renameCollection(id);
      else if (act === 'delete') void deleteCollection(id);
      else bus.emit('folder:action', { action: act as 'link', collectionId: id });
    });

    // ---- 번역 표시 갱신 ----
    // 번역이 진행되거나 끝나거나 지워지면 바로. 글자가 들어올 때마다 오는 알림에는 다시 그리지 않는다
    const lastTr = new Map<string, string>();
    api.onTranslationEvent((i) => {
      const key = `${i.status}|${i.donePages}|${i.job ? i.job.running : ''}`;
      if (lastTr.get(i.docId) === key) return;
      lastTr.set(i.docId, key);
      void reload();
    });
    // 앱 밖에서 번역본 파일을 지우거나 되돌렸을 수 있으니, 앱으로 돌아왔을 때 확인한다.
    // 달라졌을 때만 다시 그린다 (매번 그리면 앱을 깨우는 첫 클릭이 끊긴다)
    const trKey = (list: LibraryItem[]) => list.map((i) => `${i.doc.id}:${i.translation?.state ?? ''}`).join();
    window.addEventListener('focus', async () => {
      if (document.body.dataset.view !== 'home') return;
      const fresh = await api.listLibrary().catch(() => null);
      if (fresh && trKey(fresh) !== trKey(items)) await reload();
    });

    bus.on('document:closed', () => void reload());
    bus.on('library:changed', () => void reload());
    void reload();
  },
};
