// 화면 시작점: 뷰어 생성, 모듈 연결, 파일 열기·확대·단축키 처리.
import type { Api, DocumentRecord, DownloadArrived } from '../shared/types';
import { Bus } from './bus';
import { modules } from './modules';
import type { RendererContext } from './modules/types';
import { PdfViewer } from './modules/viewer';
import { appAlert, installDialogEnterKey, setColorLabels, toast } from './ui';

installDialogEnterKey();
import type { AppSettings } from '../shared/types';

declare global {
  interface Window {
    api: Api;
    menu: { onCommand(cb: (cmd: string) => void): void };
  }
}

const api = window.api;
window.addEventListener('unhandledrejection', (e) => console.error('[renderer] 처리되지 않은 오류', e.reason));
const bus = new Bus();
const viewer = new PdfViewer(document.getElementById('viewer')!);
const koViewer = new PdfViewer(document.getElementById('viewer-ko')!, '"Malgun Gothic", "맑은 고딕", sans-serif');
/** 확대·축소는 원문·번역본에 똑같이 적용해 쪽 위치를 맞춘다 */
/** 지금 쓰고 있는 쪽 보기 (원문/번역본): 마지막으로 누르거나 스크롤·휠 한 쪽 */
let activeViewer: PdfViewer = viewer;
const currentActive = (): PdfViewer => {
  const split = document.body.dataset.split;
  if (split === 'ko' && koViewer.pdf) return koViewer;
  if (split !== 'both' || !koViewer.pdf) return viewer;
  return activeViewer;
};
const markActive = () => {
  const both = document.body.dataset.split === 'both' && !!koViewer.pdf;
  viewer.container.classList.toggle('active-pane', both && activeViewer === viewer);
  koViewer.container.classList.toggle('active-pane', both && activeViewer === koViewer);
  bus.emit('viewer:active', undefined);
};
for (const v of [viewer, koViewer]) {
  const pick = () => {
    if (activeViewer === v) return;
    activeViewer = v;
    markActive();
  };
  v.container.addEventListener('pointerdown', pick);
  v.container.addEventListener('wheel', pick, { passive: true });
}
new MutationObserver(markActive).observe(document.body, { attributes: true, attributeFilter: ['data-split'] });

/** 확대·축소는 선택된 쪽 기준으로 하고, 다른 쪽도 같은 배율로 맞춘다 (스크롤 맞추기를 위해) */
const zoomBoth = (fn: (v: PdfViewer) => void) => {
  const a = currentActive();
  fn(a);
  const other = a === viewer ? koViewer : viewer;
  if (other.pdf) {
    other.setScale(a.scale);
    other.container.scrollTop = a.container.scrollTop;
  }
};
const titleEl = document.getElementById('doc-title')!;
const zoomEl = document.getElementById('zoom-label')!;
let current: DocumentRecord | null = null;
let opening: Promise<void> | null = null;

function showView(view: 'home' | 'reader') {
  document.body.dataset.view = view;
}

async function openPath(path: string): Promise<void> {
  if (current && current.path === path) return;
  // 뒤로 가기용: 떠나는 자리(라이브러리·다른 문서) 기록
  bus.emit('nav:record', undefined);
  const run = async () => {
    const { doc, data, alreadyIn } = await api.openPath(path);
    // 내용이 같은 파일이 이미 라이브러리에 있으면 기존 항목을 연다 (새 파일은 그대로 둔다)
    if (alreadyIn) toast({ title: '이미 라이브러리에 있는 문서예요', text: `기존 항목을 열었어요. 위치: ${alreadyIn.path}\n새로 연 파일(${path})은 건드리지 않았어요.`, timeout: 9000 });
    if (current?.id === doc.id && viewer.pdf) {
      current = doc;
      return;
    }
    const pdf = await viewer.load(data);
    current = doc;
    showDocTitle(doc);
    showView('reader');
    viewer.fitWidth();
    updateZoom();
    bus.emit('document:opened', { doc, pdf });
    // 지난번에 읽던 쪽으로 (첫 쪽이 아니면)
    if (doc.lastPage > 1 && doc.lastPage <= pdf.numPages) {
      const page = doc.lastPage;
      setTimeout(() => {
        if (current?.id !== doc.id) return;
        viewer.container.scrollTop = viewer.pages[page - 1]?.div.offsetTop - 10 || 0;
        toast({ title: `지난번에 읽던 ${page}쪽이에요`, actions: [{ label: '처음부터', run: () => viewer.scrollTo(1) }], timeout: 6000 });
      }, 120);
    }
    void api.setReadingPosition(doc.id, Math.max(1, doc.lastPage), pdf.numPages);
  };
  opening = (opening ?? Promise.resolve()).then(run, run);
  return opening;
}

async function goHome() {
  // 화면은 바로 라이브러리로 바꾸고, 문서 정리(PDF 닫기)는 그 뒤에 한다.
  // 정리가 늦거나 실패해도 라이브러리로 못 가는 일이 없게.
  if (current) bus.emit('nav:record', undefined);
  current = null;
  titleEl.textContent = '';
  document.title = '논문 리더';
  showView('home');
  bus.emit('document:closed', undefined);
  await Promise.all([viewer.close(), koViewer.close()]).catch((err) => console.error('[app] 문서 닫기 실패', err));
}

async function openDialog() {
  const p = await api.openFileDialog();
  if (p) await openPath(p).catch(showError);
}

function showError(err: unknown) {
  console.error(err);
  void appAlert(err instanceof Error ? err.message : String(err), 'PDF를 열 수 없습니다');
}

window.addEventListener('app:zoom-changed', () => updateZoom());

// ---- 쪽 번호: 지금 보는 쪽 / 전체 쪽, 숫자를 넣고 Enter로 이동 ----
const pageInput = document.getElementById('page-input') as HTMLInputElement;
const pageTotal = document.getElementById('page-total')!;
let pageRaf = 0;
/** 읽던 자리 저장 (스크롤이 멈춘 뒤 한 번) */
let savePosTimer: ReturnType<typeof setTimeout> | null = null;
const saveReadingPosition = () => {
  if (savePosTimer) clearTimeout(savePosTimer);
  savePosTimer = setTimeout(() => {
    if (current && viewer.pdf) void api.setReadingPosition(current.id, viewer.currentPage(), viewer.pages.length);
  }, 1200);
};
viewer.container.addEventListener('scroll', saveReadingPosition, { passive: true });

function updatePage() {
  pageRaf = 0;
  const v = currentActive();
  const total = v.pages.length;
  pageTotal.textContent = `/ ${total || 1}`;
  if (document.activeElement !== pageInput) pageInput.value = String(total ? v.currentPage() : 1);
  pageInput.style.width = `${Math.max(2, String(total).length) + 1.6}ch`;
}
const schedulePage = () => {
  if (!pageRaf) pageRaf = requestAnimationFrame(updatePage);
};
for (const v of [viewer, koViewer]) v.container.addEventListener('scroll', schedulePage, { passive: true });
new MutationObserver(schedulePage).observe(document.body, { attributes: true, attributeFilter: ['data-split', 'data-view'] });
bus.on('document:opened', () => setTimeout(schedulePage, 50));
bus.on('translation:loaded', () => setTimeout(schedulePage, 50));
pageInput.addEventListener('focus', () => pageInput.select());
pageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const v = currentActive();
    const n = Math.min(Math.max(1, parseInt(pageInput.value, 10) || 1), v.pages.length || 1);
    bus.emit('nav:record', undefined);
    v.scrollTo(n, 0, false);
    pageInput.blur();
  } else if (e.key === 'Escape') {
    pageInput.blur();
  }
});
pageInput.addEventListener('blur', schedulePage);
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'g' && document.body.dataset.view === 'reader') {
    e.preventDefault();
    pageInput.focus();
  }
});

function updateZoom() {
  zoomEl.textContent = `${Math.round(currentActive().scale * 100)}%`;
}

function command(cmd: string) {
  switch (cmd) {
    case 'open':
      return void openDialog();
    case 'home':
      return void goHome();
    case 'zoom-in':
      zoomBoth((v) => v.setScale(v.scale * 1.15));
      return updateZoom();
    case 'zoom-out':
      zoomBoth((v) => v.setScale(v.scale / 1.15));
      return updateZoom();
    case 'zoom-fit':
      zoomBoth((v) => v.fitWidth());
      return updateZoom();
    case 'toggle-sidebar':
      return void document.body.classList.toggle('sidebar-hidden');
    default:
      window.dispatchEvent(new CustomEvent('app:command', { detail: cmd }));
  }
}

const starBtnEl = document.getElementById('star-btn') as HTMLButtonElement;
function showStar(doc: DocumentRecord | null) {
  const on = !!doc?.starred;
  starBtnEl.textContent = on ? '★' : '☆';
  starBtnEl.classList.toggle('on', on);
  starBtnEl.title = on ? '중요 표시 끄기' : '이 논문에 중요 표시 (★)';
}
starBtnEl.addEventListener('click', async () => {
  if (!current) return;
  const { id } = current;
  const on = !current.starred;
  await api.setStarred([id], on);
  // 그사이 다른 문서를 열었으면 그 문서의 별은 건드리지 않는다
  if (current?.id === id) {
    current = { ...current, starred: on };
    showStar(current);
  }
  bus.emit('library:changed', undefined);
});

function showDocTitle(doc: DocumentRecord) {
  showStar(doc);
  titleEl.textContent = doc.fileName;
  titleEl.title = doc.path;
  document.title = `${doc.fileName} - 논문 리더`;
}

// 파일 이름 변경·이동 후 제목 표시 갱신
bus.on('document:updated', ({ doc }) => {
  if (current?.id !== doc.id) return;
  current = doc;
  showDocTitle(doc);
});

const ctx: RendererContext = { api, bus, viewer, koViewer, currentDoc: () => current, openPath, goHome, activeViewer: currentActive };
for (const m of modules) m.setup(ctx);

// 버튼
document.querySelectorAll<HTMLElement>('[data-cmd]').forEach((b) =>
  b.addEventListener('click', () => command(b.dataset.cmd!)),
);
window.menu.onCommand(command);

// Ctrl + 마우스 휠 확대
let wheelFactor = 1;
let wheelFrame = 0;
let wheelAnchor: { v: PdfViewer; x: number; y: number } | null = null;
// 마우스 휠 확대·축소: 기본은 Ctrl+휠, 설정에서 '휠만으로'를 켜면 휠로 확대·축소(스크롤은 Ctrl+휠)
for (const v of [viewer, koViewer]) {
  v.container.addEventListener(
    'wheel',
    (e) => {
      const wheelOnly = localStorage.getItem('reader.wheelZoom') === '1';
      const zoom = wheelOnly ? !e.ctrlKey : e.ctrlKey;
      if (!zoom) {
        if (wheelOnly && e.ctrlKey) {
          // 휠만으로 확대 모드에서 Ctrl+휠은 스크롤
          e.preventDefault();
          v.container.scrollTop += e.deltaY;
        }
        return;
      }
      e.preventDefault();
      // 휠을 돌린 만큼 부드럽게 (마우스 아래 내용이 제자리에 있도록). 한 화면 갱신 안에 온 휠은 모아서 한 번에
      const step = e.deltaMode === 1 ? 0.04 : 0.0012; // 휠 한 칸(100) ≈ 12%
      wheelFactor *= Math.exp(-Math.max(-300, Math.min(300, e.deltaY)) * step);
      wheelAnchor = { v, x: e.clientX, y: e.clientY };
      if (wheelFrame) return;
      wheelFrame = requestAnimationFrame(() => {
        const { v: target, x, y } = wheelAnchor!;
        const f = wheelFactor;
        wheelFactor = 1;
        wheelFrame = 0;
        target.setScale(target.scale * f, { x, y });
        const other = target === viewer ? koViewer : viewer;
        if (other.pdf) {
          other.setScale(target.scale);
          other.container.scrollTop = target.container.scrollTop;
          other.container.scrollLeft = target.container.scrollLeft;
        }
        updateZoom();
      });
    },
    { passive: false },
  );
}

// 끌어다 놓기
document.addEventListener('dragover', (e) => e.preventDefault());
// 여러 PDF를 한꺼번에 놓으면 첫 번째를 열고 나머지는 라이브러리에 넣는다. 이미 있던 문서는 알림 한 번으로 모아 알린다.
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const paths = [...(e.dataTransfer?.files ?? [])].filter((f) => f.name.toLowerCase().endsWith('.pdf')).map((f) => api.getPathForFile(f));
  if (!paths.length) return;
  void openPath(paths[0]).catch(showError);
  if (paths.length > 1)
    void (async () => {
      const dup: string[] = [];
      let added = 0;
      for (const p of paths.slice(1)) {
        try {
          const r = await api.openPath(p);
          if (r.alreadyIn) dup.push(p.split(/[\\/]/).pop()!);
          else added++;
        } catch (err) {
          console.warn('[drop] 넣지 못함', p, err);
        }
      }
      bus.emit('library:changed', undefined);
      toast({ title: `${added + 1}개를 라이브러리에 넣었어요`, text: dup.length ? `이미 있던 문서 ${dup.length}개는 새로 넣지 않았어요: ${dup.join(', ')}` : undefined, kind: 'ok', timeout: 9000 });
    })();
});

// 다른 곳에서 PDF를 열었을 때 (이미 실행 중인 상태)
api.onOpenPath((p) => void openPath(p).catch(showError));
// ---- 화면 설정: 밝기(어두운 화면)·글자 크기·하이라이트 색의 뜻 ----
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
let themePref: AppSettings['theme'] = 'system';
const applyTheme = () => {
  const dark = themePref === 'dark' || (themePref === 'system' && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
};
darkQuery.addEventListener('change', applyTheme);
const applyPrefs = (s: AppSettings) => {
  themePref = s.theme;
  applyTheme();
  document.documentElement.dataset.textSize = s.textSize;
  setColorLabels(s.colorLabels);
};
window.addEventListener('app:settings-changed', (e) => applyPrefs((e as CustomEvent<AppSettings>).detail));
void api.getSettings().then(applyPrefs);

// 다운로드 폴더에 새 PDF가 들어오면 라이브러리에 넣고 알려 준다
// 이미 라이브러리에 있던 문서가 다시 내려받아지면, 짧은 사이에 들어온 것들을 모아 알림 한 번으로 알린다
let dupArrived: DownloadArrived[] = [];
let dupTimer: ReturnType<typeof setTimeout> | undefined;
api.onDownloadArrived((e) => {
  bus.emit('library:changed', undefined);
  if (e.duplicate) {
    dupArrived.push(e);
    clearTimeout(dupTimer);
    dupTimer = setTimeout(() => {
      const list = dupArrived;
      dupArrived = [];
      toast({
        title: list.length > 1 ? `이미 라이브러리에 있는 문서 ${list.length}개가 다시 내려받아졌어요` : '이미 라이브러리에 있는 문서예요',
        text: `새로 넣지 않았어요 (받은 파일은 그대로): ${list.map((x) => x.fileName).join(', ')}`,
        actions: [{ label: '기존 항목 열기', primary: true, run: () => void openPath(list[0].path).catch(showError) }],
        timeout: 15000,
      });
    }, 1500);
    return;
  }
  toast({
    title: '논문이 도착했어요',
    text: e.fileName,
    kind: 'ok',
    actions: [{ label: '바로 읽기', primary: true, run: () => void openPath(e.path).catch(showError) }],
    timeout: 15000,
  });
});

// 처음 실행될 때 받은 PDF
showView('home');
api.getInitialPath().then((p) => {
  if (p) void openPath(p).catch(showError);
});
