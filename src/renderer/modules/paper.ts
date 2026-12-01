// 논문 모드: 문서를 열면 논문인지 판정하고, 서지 확인·파일 이름 변경·논문 폴더 이동 창을 띄운다.
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { extractAbstract, formatAuthor, normalizePdfName, parseAuthor, shortAuthors, suggestFileName } from '../../shared/paper';
import { INDEX_LABELS, type Author, type Collection, type CollectionSuggestion, type DocumentRecord, type IndexLabel, type PaperMeta, type PromptState } from '../../shared/types';
import { appAlert, appChoose, escapeHtml, makeMovable, showSheet, toast } from '../ui';
import { FOLDER_ADD_BLOCKED, FOLDER_REMOVE_BLOCKED, isInFolder } from '../../shared/folders';
import { probe } from '../paper-probe';
import { rangeText } from '../pdftext';
import { setupSummaryPane } from './paper-summary';
import type { RendererContext, RendererModule } from './types';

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
    /**
     * 서지 창이 어느 문서의 것인지. 창은 논문 옆에 떠 있어 그대로 다른 논문을 열 수 있으므로,
     * 창의 모든 동작은 "지금 연 문서"가 아니라 이 문서에 적용한다 (예전에는 앞 논문의 서지·파일 이름이 새 논문에 적용될 수 있었다).
     */
    let dlgDoc: DocumentRecord | null = null;
    /** 창을 실제로 띄웠는지 (채우는 중이면 아직 아님) */
    let shown = false;
    /** 창에서 고친 것이 있는지 */
    let touched = false;
    const summary = setupSummaryPane(ctx, dlg, () => dlgDoc);
    const restorePlace = makeMovable(dlg, dlg.querySelector<HTMLElement>('.pd-head')!, 'paperDialogPlace');
    const isCurrent = (docId: string) => ctx.currentDoc()?.id === docId;

    const showChip = () => {
      const doc = ctx.currentDoc();
      chip.hidden = !doc || !paper;
      document.body.dataset.paper = paper?.isPaper ? '1' : '';
      if (!paper) return;
      chip.classList.toggle('on', paper.isPaper);
      chip.textContent = paper.isPaper
        ? `논문 · ${[shortAuthors(paper.authors), paper.year].filter(Boolean).join(' ') || '서지 확인 필요'}`
        : '일반 PDF';
      chip.title = paper.isPaper ? '논문 모드입니다. 눌러서 서지 정보·파일 정리 (Ctrl+I)' : '일반 문서입니다. 눌러서 컬렉션에 넣기·논문으로 지정 (Ctrl+I)';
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
            ? '가져온 등재 목록에는 없어요. 알고 계시면 직접 체크하세요.'
            : '등재 목록을 가져오면 자동으로 표시돼요 (설정 › 학술지 등재 표시). 직접 체크해도 돼요.';
    };
    idxNote.addEventListener('click', async (e) => {
      if (!(e.target as HTMLElement).closest('[data-act=idx-auto]')) return;
      e.preventDefault();
      const doc = dlgDoc;
      if (!doc) return;
      const p = await api.updatePaper(doc.id, { indexMode: 'auto', indexing: [] });
      const lists = await api.listJournalLists();
      if (dlgDoc?.id === doc.id) fillIndex(p, lists.length);
      bus.emit('paper:changed', { docId: doc.id, paper: p });
    });

    // ---- 컬렉션 추천 ----
    const sugList = dlg.querySelector<HTMLElement>('.pd-suggest-list')!;
    const sugStatus = dlg.querySelector<HTMLElement>('.pd-suggest-status')!;
    const sugBtn = dlg.querySelector<HTMLButtonElement>('[data-act=suggest]')!;
    const sugCache = new Map<string, CollectionSuggestion>();
    let collList: Collection[] = [];
    let memberOf = new Set<string>();
    let curPdf: PDFDocumentProxy | null = null;

    const pathName = (id: string): string => {
      const names: string[] = [];
      for (let c = collList.find((x) => x.id === id), g = 0; c && g < 20; c = c.parentId ? collList.find((x) => x.id === c!.parentId) : undefined, g++) names.unshift(c.name);
      return names.join(' / ');
    };
    // ---- 컬렉션 고르기: 있는 컬렉션을 모두 칩으로 보여 주고 눌러서 넣기·빼기 (논문·일반 문서 모두) ----
    // 추천을 받았으면 추천한 컬렉션을 앞에 두고 '추천' 표시, 이유는 아래 목록에.
    const chipsEl = dlg.querySelector<HTMLElement>('.pd-coll-chips')!;
    const newCollEl = f('newColl');
    const treeOrdered = () => {
      const out: Collection[] = [];
      const walk = (parentId: string | null) => collList.filter((c) => c.parentId === parentId).forEach((c) => (out.push(c), walk(c.id)));
      walk(null);
      return out;
    };
    const renderColls = () => {
      const names = [...memberOf].map(pathName).filter(Boolean);
      dlg.querySelector('.pd-colls')!.textContent = `들어 있는 곳: ${names.length ? names.join(', ') : '아직 없음'}`;
      const doc = dlgDoc;
      const sg = doc ? sugCache.get(doc.id) : undefined;
      const rec = new Map((sg?.picks ?? []).map((p) => [p.collectionId, p.reason]));
      // 폴더 컬렉션에는 손으로 넣을 수 없으므로, 이미 들어 있을 때만 보여 준다
      const ordered = treeOrdered().filter((c) => !c.folder || memberOf.has(c.id)).sort((a, b) => Number(rec.has(b.id)) - Number(rec.has(a.id)));
      chipsEl.innerHTML = ordered.length
        ? ordered
            .map((c) => {
              const on = memberOf.has(c.id);
              const r = rec.get(c.id);
              return `<button type="button" class="sug-chip${on ? ' on' : ''}${r !== undefined ? ' rec' : ''}" data-cid="${escapeHtml(c.id)}" aria-pressed="${on}" title="${escapeHtml(pathName(c.id))}${r ? ` — 추천: ${r}` : ''}">${c.folder ? '📂' : on ? '✓' : '+'} ${escapeHtml(pathName(c.id))}${r !== undefined ? '<small class="rec-tag">추천</small>' : ''}</button>`;
            })
            .join('')
        : '<small class="muted">컬렉션이 아직 없습니다. 아래에서 새로 만드세요.</small>';
    };
    const renderSuggest = (sg: CollectionSuggestion) => {
      sugStatus.textContent = sg.error ? sg.error : sg.picks.length || sg.newName ? '추천 표시가 붙은 곳을 눌러 넣으세요' : '어울리는 컬렉션을 찾지 못했습니다';
      sugStatus.classList.toggle('err', !!sg.error);
      const rows = sg.picks
        .filter((pk) => collList.some((c) => c.id === pk.collectionId) && pk.reason)
        .map((pk) => `<li><span class="sug-name">${escapeHtml(pathName(pk.collectionId) || pk.name)}</span><span class="sug-reason">${escapeHtml(pk.reason)}</span></li>`);
      if (sg.newName)
        rows.push(`<li><button type="button" class="sug-chip new" data-new="${escapeHtml(sg.newName)}">+ 새 컬렉션 ‘${escapeHtml(sg.newName)}’ 만들어 넣기</button><span class="sug-reason">${escapeHtml(sg.newReason || '어울리는 기존 컬렉션이 없습니다')}</span></li>`);
      sugList.innerHTML = rows.join('');
      renderColls();
    };
    /** 새 컬렉션을 만들고 이 문서를 바로 넣는다 */
    const createAndAdd = async (name: string) => {
      const doc = dlgDoc;
      if (!doc || !name.trim()) return;
      const c = await api.createCollection(name, null);
      await api.addToCollection(c.id, [doc.id]);
      const colls = await api.listCollections();
      if (dlgDoc?.id === doc.id) {
        collList = colls;
        memberOf.add(c.id);
        renderColls();
        // 새 컬렉션은 맨 끝에 놓여 스크롤 아래에 숨을 수 있다
        chipsEl.querySelector(`[data-cid="${CSS.escape(c.id)}"]`)?.scrollIntoView({ block: 'nearest' });
      }
      bus.emit('library:changed', undefined);
    };
    const addNewFromInput = async () => {
      const name = newCollEl.value.trim();
      if (!name) return void newCollEl.focus();
      const same = collList.find((c) => c.name === name && !c.parentId);
      const doc = dlgDoc;
      if (same && doc) {
        // 이미 같은 이름이 있으면 새로 만들지 않고 그곳에 넣는다
        if (!memberOf.has(same.id)) {
          if (same.folder) return void toast({ title: `"${same.name}"에는 넣을 수 없어요`, text: FOLDER_ADD_BLOCKED, kind: 'warn', timeout: 9000 });
          await api.addToCollection(same.id, [doc.id]);
          if (dlgDoc?.id === doc.id) {
            memberOf.add(same.id);
            renderColls();
          }
          bus.emit('library:changed', undefined);
        }
      } else await createAndAdd(name);
      if (dlgDoc?.id === doc?.id) newCollEl.value = '';
    };
    dlg.querySelector('[data-act=new-coll]')!.addEventListener('click', () => void addNewFromInput());
    // DOI 칸에서 Enter = [DOI로 가져오기] (창은 닫히지 않는다)
    f('doi').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) dlg.querySelector<HTMLButtonElement>('[data-act=lookup]')!.click();
    });
    newCollEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault(); // 서지 창이 닫히지 않게
        void addNewFromInput();
      }
    });
    const toggleMember = async (cid: string) => {
      const doc = dlgDoc;
      if (!doc) return;
      const was = memberOf.has(cid);
      if (was) {
        const { kept } = await api.removeFromCollection(cid, [doc.id]);
        if (kept) return void toast({ title: '이 컬렉션에서는 뺄 수 없어요', text: FOLDER_REMOVE_BLOCKED, kind: 'warn', timeout: 9000 });
      } else await api.addToCollection(cid, [doc.id]);
      if (dlgDoc?.id === doc.id) {
        if (was) memberOf.delete(cid);
        else memberOf.add(cid);
        renderColls();
      }
      bus.emit('library:changed', undefined);
    };
    chipsEl.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-cid]');
      if (!btn) return;
      btn.disabled = true;
      try {
        await toggleMember(btn.dataset.cid!);
      } finally {
        btn.disabled = false;
      }
    });
    const runSuggest = async (docId: string) => {
      if (!curPdf) return;
      sugBtn.disabled = true;
      sugList.innerHTML = '';
      sugStatus.classList.remove('err');
      sugStatus.textContent = 'Claude가 초록을 읽는 중…';
      // 일반 문서는 초록이 없으니 첫 쪽 글과 파일 이름으로 고르게 한다
      const title = f('title').value.trim() || (dlgDoc?.fileName ?? '').replace(/\.pdf$/i, '');
      try {
        const head = await rangeText(curPdf, 1, 2);
        const { abstract, keywords } = extractAbstract(head);
        const sg = await api.suggestCollections(docId, { title, abstract: abstract || head.replace(/\s+/g, ' ').slice(0, 2500), keywords });
        if (!sg.error) sugCache.set(docId, sg);
        if (dlgDoc?.id === docId) renderSuggest(sg);
      } catch (err) {
        if (dlgDoc?.id === docId) {
          sugStatus.textContent = '추천을 받지 못했습니다.';
          sugStatus.classList.add('err');
        }
        console.error('[paper] 컬렉션 추천 실패', err);
      } finally {
        sugBtn.disabled = false;
      }
    };
    sugBtn.addEventListener('click', () => {
      const doc = dlgDoc;
      if (doc) void runSuggest(doc.id);
    });
    sugList.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.sug-chip');
      const doc = dlgDoc;
      if (!btn || !doc) return;
      btn.disabled = true;
      try {
        if (btn.dataset.new) {
          const sg = sugCache.get(doc.id);
          const name = btn.dataset.new;
          await createAndAdd(name);
          if (dlgDoc?.id !== doc.id) return;
          const c = collList.find((x) => x.name === name && memberOf.has(x.id));
          const next: CollectionSuggestion = { picks: c ? [{ collectionId: c.id, name: c.name, reason: sg?.newReason || '새로 만든 컬렉션' }] : [], newName: '', newReason: '' };
          sugCache.set(doc.id, next);
          renderSuggest(next);
        }
      } finally {
        btn.disabled = false;
      }
    });

    const openDialog = async (auto: boolean) => {
      const doc = ctx.currentDoc();
      if (!doc || dialogOpen) return;
      dialogOpen = true;
      dlgDoc = doc;
      touched = false;
      try {
        await fillDialog(doc, auto);
      } catch (err) {
        if (dlgDoc?.id === doc.id && !dlg.open) releaseDialog();
        throw err;
      }
    };
    const releaseDialog = () => {
      dialogOpen = false;
      dlgDoc = null;
      shown = false;
      touched = false;
    };
    /** 다른 문서로 바꾸면 서지 창을 적용하지 않고 닫는다 */
    const leaveDialog = (nextId: string | null) => {
      if (!dlgDoc || dlgDoc.id === nextId) return;
      const { fileName } = dlgDoc;
      const edited = touched && dlg.open;
      releaseDialog();
      if (dlg.open) dlg.close('');
      if (edited) toast({ title: '서지 창을 닫았어요', text: `다른 문서로 바꿔서, ${fileName}에 고쳐 쓴 내용은 적용하지 않았어요.`, kind: 'warn', timeout: 9000 });
    };
    /** 창을 채우는 동안 다른 문서로 바꿨으면 그만둔다 */
    const fillDialog = async (doc: DocumentRecord, auto: boolean) => {
      const cur = paper?.docId === doc.id ? paper : await api.getPaper(doc.id);
      const [settings, lib, colls, lists, sum] = await Promise.all([api.getSettings(), api.listLibrary(), api.listCollections(), api.listJournalLists(), api.getSummary(doc.id)]);
      const dups = cur?.isPaper ? await api.findDuplicates(doc.id).catch(() => []) : [];
      if (dlgDoc?.id !== doc.id) return;
      summary.fill(doc, sum, settings.myResearch);
      fillIndex(cur, lists.length);
      collList = colls;
      memberOf = new Set(lib.find((i) => i.doc.id === doc.id)?.collectionIds ?? []);
      renderColls();
      // 컬렉션 고르기는 논문·일반 문서 모두. 추천은 새 논문이 아직 어느 컬렉션에도 없으면 자동으로, 아니면 버튼으로
      newCollEl.value = '';
      const cached = sugCache.get(doc.id);
      if (cached) renderSuggest(cached);
      else {
        sugList.innerHTML = '';
        sugStatus.textContent = '';
        if (auto && !memberOf.size && cur?.isPaper) void runSuggest(doc.id);
      }
      nameEdited = false;
      statusEl.textContent = '';
      dlg.querySelector('.pd-title')!.textContent = auto ? '논문으로 인식했습니다' : '서지 정보·파일 정리';
      dlg.querySelector('.pd-sub')!.textContent = auto
        ? cur?.source === 'crossref'
          ? 'Crossref에서 서지를 가져왔습니다. 맞는지 확인하고, 파일 정리 방법을 고르세요.'
          : 'PDF에서 서지를 추측했습니다. 틀린 부분을 고치고, 파일 정리 방법을 고르세요.'
        : `현재 파일: ${doc.path}`;
      f('isPaper').checked = cur?.isPaper ?? true;
      form.classList.toggle('not-paper', !f('isPaper').checked);
      // 서지를 찾았으면 같은 논문이 이미 있는지 미리 알려 준다 (적용할 때 다시 묻는다)
      const dupEl = dlg.querySelector<HTMLElement>('.pd-dup')!;
      dupEl.hidden = true;
      if (cur?.isPaper) {
        if (dups.length) {
          dupEl.hidden = false;
          dupEl.textContent = `⚠ 이미 라이브러리에 있는 논문일 수 있어요 (${dups[0].level === 'doi' ? 'DOI가 같음' : '제목·제1저자·연도가 같음'}): ${dups[0].title}${dups.length > 1 ? ` 외 ${dups.length - 1}개` : ''}`;
        }
      }
      fillForm({ doi: '', title: '', authors: [], year: null, journal: '', ...cur });
      const suggested = f('fileName').value;
      const alreadyNamed = suggested.toLowerCase() === doc.fileName.toLowerCase();
      f('doRename').checked = !alreadyNamed;
      const inFolder = !!settings.paperFolder && sameDir(dirOf(doc.path), settings.paperFolder);
      // 폴더 컬렉션의 파일을 옮기면 그 컬렉션에서 빠지므로 꺼 둔다 (논문 폴더가 연결한 폴더 안이면 옮겨도 남는다)
      const target = `${settings.paperFolder}\\${doc.fileName}`;
      const leaving = colls.filter(
        ({ folder: l }) => l && isInFolder(doc.path, l.path, l.includeSub) && !(settings.paperFolder && isInFolder(target, l.path, l.includeSub)),
      );
      f('doMove').checked = !inFolder && !leaving.length;
      f('doMove').disabled = inFolder;
      dlg.querySelector('.pd-folder')!.textContent = inFolder
        ? `이미 논문 폴더에 있습니다: ${settings.paperFolder}`
        : leaving.length
          ? `이 파일은 폴더와 연결된 컬렉션(${leaving.map((c) => c.name).join(', ')})에 있어요. 논문 폴더로 옮기면 그 컬렉션에서 빠지므로 꺼 두었어요. 이름은 바꿔도 괜찮아요.`
          : settings.paperFolder
          ? `옮길 곳: ${settings.paperFolder}`
          : '처음 한 번은 논문을 모아 둘 폴더를 고르는 창이 뜹니다.';
      shown = true;
      showSheet(dlg);
      restorePlace();
      // 요약은 처음 열어 저절로 뜬 창에서만 저절로 만든다 (이미 있는 논문을 한꺼번에 만들지 않는다)
      if (auto && cur?.isPaper && settings.autoSummary && sum.status === 'none') void summary.generate(doc);
    };

    form.addEventListener('input', (e) => {
      const name = (e.target as HTMLInputElement).name;
      // 컬렉션은 고르는 즉시, 요약·메모(sum…)는 쓰는 즉시 저장된다
      if (name !== 'newColl' && !name.startsWith('sum')) touched = true;
      // 일반 문서면 서지·파일 정리 칸을 접는다 (논문 전용 동작을 강요하지 않음). 컬렉션은 그대로 쓸 수 있다
      if (name === 'isPaper') form.classList.toggle('not-paper', !f('isPaper').checked);
      if (name === 'fileName') nameEdited = true;
      else if (['title', 'authors', 'year'].includes(name)) refreshName();
    });

    dlg.querySelector('[data-act=lookup]')!.addEventListener('click', async () => {
      const doi = f('doi').value.trim();
      if (!doi) return void (statusEl.textContent = 'DOI를 먼저 입력하세요.');
      statusEl.textContent = '서지를 찾는 중…';
      const docId = dlgDoc?.id;
      const found = await api.lookupDoi(doi);
      if (dlgDoc?.id !== docId) return; // 그사이 다른 문서로 바꿈
      touched = true;
      if (!found) return void (statusEl.textContent = '찾지 못했습니다. DOI가 맞는지, 인터넷이 되는지 확인하세요.');
      fillForm(found);
      statusEl.textContent = '서지를 가져왔습니다.';
    });
    dlg.querySelector('[data-act=refind]')!.addEventListener('click', async () => {
      const doc = dlgDoc;
      if (!doc || !curPdf) return;
      statusEl.textContent = 'PDF를 다시 읽고 서지를 찾는 중…';
      let found: Partial<PaperMeta> | null = null;
      try {
        found = await api.refindPaper(doc.id, await probe(curPdf));
      } catch (err) {
        console.warn('[paper] 서지 다시 찾기 실패', err);
      }
      if (dlgDoc?.id !== doc.id) return; // 그사이 다른 문서로 바꿈
      touched = true;
      if (!found) return void (statusEl.textContent = '찾지 못했습니다. 직접 고치거나 DOI를 넣어 보세요.');
      fillForm(found);
      statusEl.textContent = '새로 찾은 서지를 채웠습니다. 맞으면 [적용]을 누르세요.';
    });

    dlg.addEventListener('close', async () => {
      // close 이벤트는 늦게 온다: 앞 문서의 것이면(새 문서의 창을 채우는 중이거나 이미 띄웠으면) 새 창을 건드리지 않는다
      if (!shown || dlg.open) return;
      const doc = dlgDoc;
      releaseDialog();
      const action = dlg.returnValue;
      dlg.returnValue = '';
      if (!doc) return;
      try {
        if (action === 'apply') await apply(doc);
        else if (action === 'never' || action === 'later') await setPrompt(doc, action);
      } catch (err) {
        void appAlert(err instanceof Error ? err.message : String(err), '처리하지 못했습니다');
      }
    });

    const setPrompt = async (doc: DocumentRecord, state: PromptState) => {
      const p = await api.updatePaper(doc.id, { promptState: state });
      bus.emit('paper:changed', { docId: doc.id, paper: p });
    };

    /**
     * 같은 논문이 이미 있으면 고르게 한다. 계속 적용하려면 true.
     * [기존 논문 열기]: 새 항목은 라이브러리에서만 빼고(파일은 그대로, 되돌리기 가능) 기존 항목을 연다.
     */
    const confirmNotDuplicate = async (doc: DocumentRecord, v: ReturnType<typeof readForm>): Promise<boolean> => {
      const dups = await api.findDuplicates(doc.id, { doi: v.doi, title: v.title, authors: v.authors, year: v.year }).catch(() => []);
      if (!dups.length) return true;
      const d = dups[0];
      const why = d.level === 'doi' ? 'DOI가 같습니다' : '제목·제1저자·연도가 같습니다';
      const msg =
        `이미 라이브러리에 있는 논문입니다 (${why}).\n\n` +
        `· ${d.title}\n  위치: ${d.path}\n  하이라이트 ${d.annotationCount - d.noteCount}개 · 메모 ${d.noteCount}개` +
        (dups.length > 1 ? `\n  (그 밖에 ${dups.length - 1}개 더)` : '') +
        `\n\n방금 연 파일은 지우거나 옮기지 않습니다.`;
      const pick = await appChoose(msg, {
        title: '같은 논문이 있어요',
        choices: [
          { value: 'different', label: '다른 논문임' },
          { value: 'keep', label: '그래도 따로 저장' },
          { value: 'open', label: '기존 논문 열기', primary: true },
        ],
      });
      if (pick === 'keep') return true;
      if (pick === 'different') {
        await api.dismissDuplicate([doc.id, ...dups.map((x) => x.docId)]);
        return true;
      }
      if (pick !== 'open') return false; // 창을 닫음: 아무것도 바꾸지 않는다
      await api.deleteDocuments([doc.id], { trashFiles: false });
      bus.emit('library:changed', undefined);
      await ctx.openPath(d.path).catch(() => void appAlert(d.path, '기존 논문 파일을 찾을 수 없습니다'));
      toast({
        title: '기존 논문을 열었어요',
        text: '방금 연 파일은 라이브러리에 넣지 않았어요 (파일은 그대로).',
        actions: [
          {
            label: '되돌리기',
            run: () =>
              void api.restoreDocuments([doc.id]).then(() => bus.emit('library:changed', undefined)),
          },
        ],
        timeout: 12000,
      });
      return false;
    };

    const apply = async (doc: DocumentRecord) => {
      // 창의 값은 처음에 모두 읽어 둔다: 기다리는 사이에 창이 다른 문서의 것으로 바뀌어도 섞이지 않게
      const v = readForm();
      const idx = checkedIndex();
      const idxChanged = idx.join('|') !== idxOriginal;
      const name = f('doRename').checked ? normalizePdfName(f('fileName').value) : '';
      const move = f('doMove').checked && !f('doMove').disabled;
      if (v.isPaper && !(await confirmNotDuplicate(doc, v))) return;
      const saved = await api.updatePaper(doc.id, { ...v, confirmed: true, promptState: 'done', ...(idxChanged ? { indexing: idx, indexMode: 'manual' as const } : {}) });
      bus.emit('paper:changed', { docId: doc.id, paper: saved });
      try {
        await organize(doc, v.isPaper, name, move);
      } finally {
        // 파일 정리가 끝났으면(그만뒀거나 실패해도 서지는 저장됨) 지금 위치에 MD를 만든다
        bus.emit('paper:applied', { docId: doc.id });
      }
    };
    /** 적용의 뒷부분: 파일 이름 바꾸기·논문 폴더로 옮기기 */
    const organize = async (doc: DocumentRecord, isPaper: boolean, name: string, move: boolean) => {
      let updated = doc;
      if (!isPaper) {
        // 일반 문서로 지정했으면 파일(이름·위치)은 건드리지 않는다. 목록의 논문/문서 표시는 바로 바꾼다
        bus.emit('library:changed', undefined);
        return;
      }
      // 파일 정리 (이름 바꾸기 → 논문 폴더로). 다른 프로그램이 파일을 열고 있으면 서지는 저장된 채로 [다시 시도]를 고르게 한다
      for (;;) {
        try {
          if (name && name.toLowerCase() !== updated.fileName.toLowerCase()) updated = await api.renameDocument(doc.id, name);
          if (move) {
            const moved = await api.moveToPaperFolder(doc.id);
            if (moved) updated = moved;
          }
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('[파일 사용 중]')) throw err;
          const pick = await appChoose(
            `${msg.slice(msg.indexOf('[파일 사용 중]') + '[파일 사용 중]'.length).trim()}\n\n서지 정보는 저장했습니다. 그 프로그램에서 이 파일을 닫은 뒤 [다시 시도]를 누르세요.\n(나중에 위쪽 논문 칩(Ctrl+I)에서 다시 [적용]해도 됩니다)`,
            { title: '파일을 다른 프로그램이 쓰고 있어요', choices: [{ value: 'later', label: '나중에' }, { value: 'retry', label: '다시 시도', primary: true }] },
          );
          if (pick !== 'retry') break;
        }
      }
      if (updated !== doc) bus.emit('document:updated', { doc: updated });
      bus.emit('library:changed', undefined);
    };

    // ---- 문서 열릴 때 판정 ----
    bus.on('document:opened', async ({ doc, pdf }) => {
      leaveDialog(doc.id);
      curPdf = pdf;
      if (paper?.docId !== doc.id) paper = null;
      showChip();
      // 늦게 온 앞 문서의 결과가 새 문서의 서지로 들어가지 않게, 받은 뒤 지금 문서인지 본다
      let found = await api.getPaper(doc.id);
      if (!isCurrent(doc.id)) return;
      paper = found;
      showChip();
      // Crossref에서 가져온 서지도 다시 보낸다: main이 PDF 제목과 안 맞으면(예전에 참고문헌 DOI를 잘못 잡은 경우) 다시 찾는다
      if (!found || found.source === 'crossref') {
        const before = found;
        try {
          found = await api.detectPaper(doc.id, await probe(pdf));
        } catch (err) {
          console.error('[paper] 판정 실패', err);
          if (!before) return;
          found = before;
        }
        if (!isCurrent(doc.id)) return;
        paper = found;
        showChip();
        if (!before || found.title !== before.title || found.doi !== before.doi) bus.emit('paper:changed', { docId: doc.id, paper: found });
      }
      // 서지 창은 논문마다 처음 열 때 한 번만 저절로 뜬다. 그다음부터는 위쪽 논문 칩(Ctrl+I)으로 연다.
      if (found.isPaper && found.promptState === '') {
        void openDialog(true);
        const later = await api.updatePaper(doc.id, { promptState: 'later' });
        if (isCurrent(doc.id)) paper = later;
      }
    });
    bus.on('document:updated', ({ doc }) => {
      if (dlgDoc?.id === doc.id) dlgDoc = doc;
    });
    bus.on('document:closed', () => {
      leaveDialog(null);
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
