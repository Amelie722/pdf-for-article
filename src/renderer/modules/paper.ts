// 논문 모드: 문서를 열면 논문인지 판정하고, 서지 확인·파일 이름 변경·논문 폴더 이동 창을 띄운다.
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { formatAuthor, normalizePdfName, parseAuthor, shortAuthors, suggestFileName } from '../../shared/paper';
import { INDEX_LABELS, type Author, type DocumentRecord, type IndexLabel, type PaperMeta, type PaperProbe, type PromptState } from '../../shared/types';
import { escapeHtml } from '../ui';
import { largestText, rangeText } from '../pdftext';
import type { RendererContext, RendererModule } from './types';

async function probe(pdf: PDFDocumentProxy): Promise<PaperProbe> {
  const meta = await pdf.getMetadata().catch(() => null);
  const info = (meta?.info ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  return {
    numPages: pdf.numPages,
    info: { title: str(info.Title), author: str(info.Author), subject: str(info.Subject), keywords: str(info.Keywords) },
    headText: (await rangeText(pdf, 1, 3)).slice(0, 20000),
    tailText: (await rangeText(pdf, pdf.numPages - 1, pdf.numPages)).slice(0, 20000),
    largestText: await largestText(pdf, 1),
  };
}

const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, '');
const sameDir = (a: string, b: string) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

export const paperModule: RendererModule = {
  id: 'paper',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    const chip = document.getElementById('paper-chip') as HTMLButtonElement;
    const dlg = document.getElementById('paper-dialog') as HTMLDialogElement;
    const form = dlg.querySelector('form')!;
    const f = <T extends HTMLElement = HTMLInputElement>(name: string) => form.querySelector<T>(`[name=${name}]`)!;
    const statusEl = dlg.querySelector<HTMLElement>('.pd-status')!;
    let paper: PaperMeta | null = null;
    let dialogOpen = false;

    const showChip = () => {
      const doc = ctx.currentDoc();
      chip.hidden = !doc || !paper;
      document.body.dataset.paper = paper?.isPaper ? '1' : '';
      if (!paper) return;
      chip.classList.toggle('on', paper.isPaper);
      chip.textContent = paper.isPaper
        ? `논문 · ${[shortAuthors(paper.authors), paper.year].filter(Boolean).join(' ') || '서지 확인 필요'}`
        : '일반 PDF';
      chip.title = paper.isPaper ? '논문 모드입니다. 눌러서 서지 정보·파일 정리 (Ctrl+I)' : '논문으로 지정하려면 누르세요 (Ctrl+I)';
    };

    // ---- 서지 창 ----
    const readForm = () => ({
      isPaper: f('isPaper').checked,
      doi: f('doi').value.trim(),
      title: f('title').value.replace(/\s+/g, ' ').trim(),
      authors: f<HTMLTextAreaElement>('authors')
        .value.split('\n')
        .map(parseAuthor)
        .filter((a): a is Author => !!a),
      year: Number(f('year').value) || null,
      journal: f('journal').value.trim(),
    });

    let nameEdited = false;
    const refreshName = () => {
      if (nameEdited) return;
      f('fileName').value = suggestFileName(readForm());
    };

    const fillForm = (m: Partial<PaperMeta>) => {
      if (m.doi !== undefined) f('doi').value = m.doi;
      if (m.title !== undefined) f('title').value = m.title;
      if (m.authors !== undefined) f<HTMLTextAreaElement>('authors').value = m.authors.map(formatAuthor).join('\n');
      if (m.year !== undefined) f('year').value = m.year ? String(m.year) : '';
      if (m.journal !== undefined) f('journal').value = m.journal;
      refreshName();
    };

    // ---- 등재 ----
    const idxChecks = dlg.querySelector<HTMLElement>('.idx-checks')!;
    const idxNote = dlg.querySelector<HTMLElement>('.idx-note')!;
    let idxOriginal = '';
    const checkedIndex = () => [...idxChecks.querySelectorAll<HTMLInputElement>('input:checked')].map((c) => c.value as IndexLabel);
    const fillIndex = (m: PaperMeta | null, listCount: number) => {
      const on = new Set(m?.indexing ?? []);
      idxChecks.innerHTML = INDEX_LABELS.map(
        (l) => `<label class="check idx"><input type="checkbox" value="${escapeHtml(l)}"${on.has(l) ? ' checked' : ''}> ${escapeHtml(l)}</label>`,
      ).join('');
      idxOriginal = checkedIndex().join('|');
      const manual = m?.indexMode === 'manual';
      idxNote.innerHTML = manual
        ? '직접 지정했습니다. <a href="#" data-act="idx-auto">목록 기준 자동으로 되돌리기</a>'
        : on.size
          ? `등재 목록${listCount ? '' : '(DOAJ)'}에서 자동으로 확인했습니다.${m?.issn.length ? ` ISSN ${escapeHtml(m.issn.join(', '))}` : ''}`
          : listCount
            ? '<b class="idx-need">확인 필요</b> — 가져온 등재 목록에서 찾지 못했습니다. 알고 계시면 직접 체크하세요.'
            : '<b class="idx-need">확인 필요</b> — 설정 › 학술지 등재 목록에서 Scopus·WoS·KCI 목록 파일을 가져오면 자동으로 확인합니다. 직접 체크해도 됩니다.';
    };
    idxNote.addEventListener('click', async (e) => {
      if (!(e.target as HTMLElement).closest('[data-act=idx-auto]')) return;
      e.preventDefault();
      const doc = ctx.currentDoc();
      if (!doc) return;
      paper = await api.updatePaper(doc.id, { indexMode: 'auto', indexing: [] });
      fillIndex(paper, (await api.listJournalLists()).length);
      bus.emit('paper:changed', { docId: doc.id, paper });
    });

    const openDialog = async (auto: boolean) => {
      const doc = ctx.currentDoc();
      if (!doc || dialogOpen) return;
      const cur = paper ?? (await api.getPaper(doc.id));
      const [settings, lib, colls, lists] = await Promise.all([api.getSettings(), api.listLibrary(), api.listCollections(), api.listJournalLists()]);
      fillIndex(cur, lists.length);
      const inColls = (lib.find((i) => i.doc.id === doc.id)?.collectionIds ?? [])
        .map((id) => colls.find((c) => c.id === id)?.name)
        .filter(Boolean);
      dlg.querySelector('.pd-colls')!.textContent = `소속 컬렉션: ${inColls.length ? inColls.join(', ') : '없음 (라이브러리에서 우클릭 → 컬렉션에 추가)'}`;
      dialogOpen = true;
      nameEdited = false;
      statusEl.textContent = '';
      dlg.querySelector('.pd-title')!.textContent = auto ? '논문으로 인식했습니다' : '서지 정보·파일 정리';
      dlg.querySelector('.pd-sub')!.textContent = auto
        ? cur?.source === 'crossref'
          ? 'DOI로 Crossref에서 서지를 가져왔습니다. 맞는지 확인하고, 파일 정리 방법을 고르세요.'
          : 'PDF에서 서지를 추측했습니다. 틀린 부분을 고치고, 파일 정리 방법을 고르세요.'
        : `현재 파일: ${doc.path}`;
      f('isPaper').checked = cur?.isPaper ?? true;
      fillForm({ doi: '', title: '', authors: [], year: null, journal: '', ...cur });
      const suggested = f('fileName').value;
      const alreadyNamed = suggested.toLowerCase() === doc.fileName.toLowerCase();
      f('doRename').checked = !alreadyNamed;
      const inFolder = !!settings.paperFolder && sameDir(dirOf(doc.path), settings.paperFolder);
      f('doMove').checked = !inFolder;
      f('doMove').disabled = inFolder;
      dlg.querySelector('.pd-folder')!.textContent = inFolder
        ? `이미 논문 폴더에 있습니다: ${settings.paperFolder}`
        : settings.paperFolder
          ? `옮길 곳: ${settings.paperFolder}`
          : '처음 한 번은 논문을 모아 둘 폴더를 고르는 창이 뜹니다.';
      dlg.showModal();
    };

    form.addEventListener('input', (e) => {
      const name = (e.target as HTMLInputElement).name;
      if (name === 'fileName') nameEdited = true;
      else if (['title', 'authors', 'year'].includes(name)) refreshName();
    });

    dlg.querySelector('[data-act=lookup]')!.addEventListener('click', async () => {
      const doi = f('doi').value.trim();
      if (!doi) return void (statusEl.textContent = 'DOI를 먼저 입력하세요.');
      statusEl.textContent = 'Crossref에서 찾는 중…';
      const found = await api.lookupDoi(doi);
      if (!found) return void (statusEl.textContent = '찾지 못했습니다. DOI가 맞는지, 인터넷이 되는지 확인하세요.');
      fillForm(found);
      statusEl.textContent = '서지를 가져왔습니다.';
    });

    dlg.addEventListener('close', async () => {
      dialogOpen = false;
      const doc = ctx.currentDoc();
      const action = dlg.returnValue;
      dlg.returnValue = '';
      if (!doc) return;
      try {
        if (action === 'apply') await apply(doc);
        else if (action === 'never' || action === 'later') await setPrompt(doc, action);
      } catch (err) {
        alert(`처리하지 못했습니다.\n${err instanceof Error ? err.message : String(err)}`);
      }
    });

    const setPrompt = async (doc: DocumentRecord, state: PromptState) => {
      paper = await api.updatePaper(doc.id, { promptState: state });
      bus.emit('paper:changed', { docId: doc.id, paper });
    };

    const apply = async (doc: DocumentRecord) => {
      const v = readForm();
      const idx = checkedIndex();
      const idxChanged = idx.join('|') !== idxOriginal;
      paper = await api.updatePaper(doc.id, { ...v, confirmed: true, promptState: 'done', ...(idxChanged ? { indexing: idx, indexMode: 'manual' as const } : {}) });
      bus.emit('paper:changed', { docId: doc.id, paper });
      let updated = doc;
      if (!v.isPaper) return; // 일반 PDF로 지정했으면 파일은 건드리지 않는다
      if (f('doRename').checked) {
        const name = normalizePdfName(f('fileName').value);
        if (name.toLowerCase() !== updated.fileName.toLowerCase()) updated = await api.renameDocument(doc.id, name);
      }
      if (f('doMove').checked && !f('doMove').disabled) {
        const moved = await api.moveToPaperFolder(doc.id);
        if (moved) updated = moved;
      }
      if (updated !== doc) bus.emit('document:updated', { doc: updated });
      bus.emit('library:changed', undefined);
    };

    // ---- 문서 열릴 때 판정 ----
    bus.on('document:opened', async ({ doc, pdf }) => {
      paper = await api.getPaper(doc.id);
      showChip();
      // Crossref에서 가져온 서지도 다시 보낸다: main이 PDF 제목과 안 맞으면(예전에 참고문헌 DOI를 잘못 잡은 경우) 다시 찾는다
      if (!paper || paper.source === 'crossref') {
        const before = paper;
        try {
          paper = await api.detectPaper(doc.id, await probe(pdf));
        } catch (err) {
          console.error('[paper] 판정 실패', err);
          if (!before) return;
          paper = before;
        }
        if (ctx.currentDoc()?.id !== doc.id) return;
        showChip();
        if (!before || paper.title !== before.title || paper.doi !== before.doi) bus.emit('paper:changed', { docId: doc.id, paper });
      }
      if (paper.isPaper && (paper.promptState === '' || paper.promptState === 'later')) void openDialog(true);
    });
    bus.on('document:closed', () => {
      paper = null;
      showChip();
    });
    bus.on('paper:changed', ({ docId, paper: p }) => {
      if (ctx.currentDoc()?.id === docId) {
        paper = p;
        showChip();
      }
    });

    chip.addEventListener('click', () => void openDialog(false));
    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'paper-info') void openDialog(false);
    });
  },
};
