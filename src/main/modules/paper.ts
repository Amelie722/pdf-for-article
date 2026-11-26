// 논문 모듈: 논문 판정, 서지 추출(DOI → Crossref), 서지 수정, 파일 이름 변경, 논문 폴더로 이동.
import { BrowserWindow, dialog } from 'electron';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { cleanTitle, detectPaper, findIssn, findOwnDoi, guessYear, normalizePdfName, parseAuthorList, titleMatchesText } from '../../shared/paper';
import { Author, Channels, DocumentRecord, PaperMeta, PaperPatch, PaperProbe, PromptState } from '../../shared/types';
import type { Db } from '../db';
import { fetchDoaj, lookupIndexing } from '../journal-index';
import { getSetting, setSetting } from '../settings-store';
import { getDocument } from './documents';
import type { MainModule } from './types';

interface PaperRow {
  doc_id: string;
  is_paper: number;
  score: number;
  doi: string;
  title: string;
  authors: string;
  year: number | null;
  journal: string;
  source: string;
  confirmed: number;
  prompt_state: string;
  issn: string;
  indexing: string;
  index_mode: string;
  doaj: number | null;
}

const toMeta = (r: PaperRow): PaperMeta => ({
  docId: r.doc_id,
  isPaper: !!r.is_paper,
  score: r.score,
  doi: r.doi,
  title: r.title,
  authors: JSON.parse(r.authors) as Author[],
  year: r.year ?? null,
  journal: r.journal,
  source: r.source as PaperMeta['source'],
  confirmed: !!r.confirmed,
  promptState: r.prompt_state as PromptState,
  issn: JSON.parse(r.issn || '[]'),
  indexing: JSON.parse(r.indexing || '[]'),
  indexMode: r.index_mode === 'manual' ? 'manual' : 'auto',
});

/** 모든 서지를 한 번에 (라이브러리 목록용) */
export function listPapers(db: Db): Map<string, PaperMeta> {
  return new Map(db.all<PaperRow>('SELECT * FROM papers').map((r) => [r.doc_id, toMeta(r)]));
}

export function getPaper(db: Db, docId: string): PaperMeta | null {
  const row = db.get<PaperRow>('SELECT * FROM papers WHERE doc_id = ?', [docId]);
  return row ? toMeta(row) : null;
}

function savePaper(db: Db, m: PaperMeta): PaperMeta {
  // 자동 판정이면 등재 정보를 다시 맞춘다 (학술지·ISSN이 바뀌었을 수 있음)
  if (m.indexMode === 'auto') {
    const doaj = db.get<{ doaj: number | null }>('SELECT doaj FROM papers WHERE doc_id = ?', [m.docId])?.doaj;
    m = { ...m, indexing: lookupIndexing(db, m.issn, m.journal, doaj == null ? null : !!doaj) };
  }
  db.run(
    `INSERT INTO papers (doc_id, is_paper, score, doi, title, authors, year, journal, source, confirmed, prompt_state, updated_at, issn, indexing, index_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(doc_id) DO UPDATE SET is_paper = excluded.is_paper, score = excluded.score, doi = excluded.doi,
       title = excluded.title, authors = excluded.authors, year = excluded.year, journal = excluded.journal,
       source = excluded.source, confirmed = excluded.confirmed, prompt_state = excluded.prompt_state,
       updated_at = excluded.updated_at, issn = excluded.issn, indexing = excluded.indexing, index_mode = excluded.index_mode`,
    [
      m.docId,
      m.isPaper ? 1 : 0,
      m.score,
      m.doi,
      m.title,
      JSON.stringify(m.authors),
      m.year,
      m.journal,
      m.source,
      m.confirmed ? 1 : 0,
      m.promptState,
      new Date().toISOString(),
      JSON.stringify(m.issn ?? []),
      JSON.stringify(m.indexing ?? []),
      m.indexMode ?? 'auto',
    ],
  );
  return getPaper(db, m.docId)!;
}

const stripTags = (s: string) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

const CROSSREF_HEADERS = { 'User-Agent': 'PaperReader (desktop PDF reader)' };

/** Crossref 응답 한 건을 서지로 */
function fromCrossref(msg: any, doi = ''): Partial<PaperMeta> {
  const authors: Author[] = (msg.author ?? [])
    .map((a: any) => ({ family: String(a.family ?? a.name ?? '').trim(), given: String(a.given ?? '').trim() }))
    .filter((a: Author) => a.family);
  const dateParts = msg.issued?.['date-parts'] ?? msg['published-print']?.['date-parts'] ?? msg['published-online']?.['date-parts'];
  const year = Number(dateParts?.[0]?.[0]) || null;
  return {
    doi: String(msg.DOI ?? doi),
    title: stripTags(String(msg.title?.[0] ?? '')),
    authors,
    year,
    journal: stripTags(String(msg['container-title']?.[0] ?? '')),
    issn: Array.isArray(msg.ISSN) ? msg.ISSN.map(String) : [],
    source: 'crossref',
  };
}

/** Crossref에서 DOI의 서지를 가져온다. 인터넷이 안 되거나 없는 DOI면 null */
export async function lookupCrossref(doi: string): Promise<Partial<PaperMeta> | null> {
  if (!doi) return null;
  try {
    const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
      headers: CROSSREF_HEADERS,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return fromCrossref(((await res.json()) as { message: any }).message, doi);
  } catch (err) {
    console.warn('[paper] Crossref 조회 실패', err);
    return null;
  }
}

/** 제목 등으로 Crossref 검색 (ISSN을 알면 그 학술지 안에서) */
async function searchCrossref(query: string, issn?: string): Promise<Partial<PaperMeta>[]> {
  const q = new URLSearchParams({ 'query.bibliographic': query.slice(0, 400), rows: '5' });
  if (issn) q.set('filter', `issn:${issn}`);
  try {
    const res = await fetch(`https://api.crossref.org/works?${q}`, { headers: CROSSREF_HEADERS, signal: AbortSignal.timeout(12000) });
    if (!res.ok) return [];
    const items = ((await res.json()) as { message: { items?: any[] } }).message.items ?? [];
    return items.map((m) => fromCrossref(m));
  } catch (err) {
    console.warn('[paper] Crossref 검색 실패', err);
    return [];
  }
}

/**
 * PDF에 맞는 서지 찾기.
 * 1) 본문의 DOI로 조회하되, 돌아온 제목이 PDF 앞부분에 실제로 있을 때만 믿는다.
 * 2) 아니면 제목 후보로 Crossref를 검색해, 제목이 PDF와 맞는 첫 결과를 쓴다.
 */
export async function findBibliography(probe: PaperProbe, doi: string, titleGuess: string): Promise<Partial<PaperMeta> | null> {
  const front = probe.headText.slice(0, 12000);
  if (doi) {
    const found = await lookupCrossref(doi);
    // 한글 논문은 영문 제목이 끝쪽(영문 초록)에만 있기도 해서 끝쪽까지 본다
    if (found?.title && titleMatchesText(found.title, front + '\n' + probe.tailText)) return found;
  }
  const query = titleGuess || front.slice(0, 300);
  if (!query.trim()) return null;
  const issns = findIssn(front);
  for (const issn of issns.length ? [issns[0], undefined] : [undefined]) {
    for (const cand of await searchCrossref(query, issn)) {
      if (cand.title && titleMatchesText(cand.title, front)) return cand;
    }
  }
  return null;
}

const samePath = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

/** 같은 이름이 있으면 "이름 (2).pdf" 식으로 번호를 붙인다. */
function uniquePath(target: string, current: string): string {
  if (!existsSync(target) || samePath(target, current)) return target;
  const ext = extname(target);
  const stem = target.slice(0, -ext.length);
  for (let i = 2; ; i++) {
    const p = `${stem} (${i})${ext}`;
    if (!existsSync(p) || samePath(p, current)) return p;
  }
}

/** 파일을 옮긴다. 다른 드라이브면 복사 후 원본 삭제 */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err: any) {
    if (err?.code !== 'EXDEV') throw err;
    await copyFile(from, to);
    await unlink(from);
  }
}

function updateDocPath(db: Db, docId: string, path: string): DocumentRecord {
  db.run('UPDATE documents SET path = ?, file_name = ? WHERE id = ?', [path, basename(path), docId]);
  return getDocument(db, docId);
}

/** 논문 폴더를 고르는 창. 고르면 저장하고 경로를, 취소하면 '' */
export async function choosePaperFolder(db: Db, win: BrowserWindow | null): Promise<string> {
  const opts = {
    title: '논문 폴더 선택',
    message: '논문 PDF를 모아 둘 폴더를 고르세요.',
    properties: ['openDirectory' as const, 'createDirectory' as const],
    defaultPath: getSetting(db, 'paperFolder') || undefined,
  };
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  const folder = res.canceled ? '' : res.filePaths[0] ?? '';
  if (folder) setSetting(db, 'paperFolder', folder);
  return folder;
}

export const paperModule: MainModule = {
  id: 'paper',
  setup({ db, handle, getWindow }) {
    /** OpenAlex로 DOAJ 등재 여부를 확인해 저장 (기다리지 않음) */
    const checkDoaj = async (docId: string, issns: string[]) => {
      const doaj = await fetchDoaj(issns);
      if (doaj == null) return;
      db.run('UPDATE papers SET doaj = ? WHERE doc_id = ?', [doaj ? 1 : 0, docId]);
      const cur = getPaper(db, docId);
      if (cur && cur.indexMode === 'auto') savePaper(db, cur);
    };
    handle(Channels.getPaper, (_e, docId: string) => getPaper(db, docId));

    handle(Channels.detectPaper, async (_e, docId: string, probe: PaperProbe): Promise<PaperMeta> => {
      const existing = getPaper(db, docId);
      // 예전 방식(참고문헌의 DOI)으로 잘못 가져온 서지는 다시 찾고, 서지 창을 다시 띄운다
      const oldDoi = (existing?.source === 'crossref' && existing.doi.toLowerCase()) || '';
      const wrong = !!oldDoi && probe.tailText.toLowerCase().includes(oldDoi) && findOwnDoi(probe.headText).toLowerCase() !== oldDoi;
      if (existing && !wrong) return existing;
      const d = detectPaper(probe);
      let meta: PaperMeta = {
        docId,
        isPaper: d.isPaper,
        score: d.score,
        doi: d.doi,
        title: cleanTitle(probe.info.title) || cleanTitle(probe.largestText),
        authors: parseAuthorList(probe.info.author ?? ''),
        year: guessYear(probe.headText),
        journal: '',
        source: 'pdf',
        confirmed: false,
        promptState: '',
        issn: [],
        indexing: [],
        indexMode: 'auto',
      };
      if (wrong) meta = { ...meta, isPaper: true };
      if (meta.isPaper) {
        const found = await findBibliography(probe, d.doi, meta.title);
        if (found) meta = { ...meta, ...found, title: found.title || meta.title, authors: found.authors?.length ? found.authors : meta.authors };
      }
      const saved = savePaper(db, meta);
      if (saved.isPaper && saved.issn.length) void checkDoaj(docId, saved.issn);
      return saved;
    });

    handle(Channels.updatePaper, (_e, docId: string, patch: PaperPatch) => {
      const cur = getPaper(db, docId);
      const base: PaperMeta = cur ?? {
        docId,
        isPaper: true,
        score: 0,
        doi: '',
        title: '',
        authors: [],
        year: null,
        journal: '',
        source: 'user',
        confirmed: false,
        promptState: '',
        issn: [],
        indexing: [],
        indexMode: 'auto',
      };
      const next = { ...base, ...patch };
      // 등재를 직접 고르면 수동, '자동'을 고르면 다시 목록으로
      if (patch.indexing && !patch.indexMode) next.indexMode = 'manual';
      const saved = savePaper(db, next);
      if (patch.issn?.length) void checkDoaj(docId, patch.issn);
      return saved;
    });

    handle(Channels.lookupDoi, (_e, doi: string) => lookupCrossref(doi.trim()));

    handle(Channels.renameDocument, async (_e, docId: string, fileName: string) => {
      const doc = getDocument(db, docId);
      const target = uniquePath(join(dirname(doc.path), normalizePdfName(fileName)), doc.path);
      if (target === doc.path) return doc;
      await rename(doc.path, target);
      return updateDocPath(db, docId, target);
    });

    handle(Channels.moveToPaperFolder, async (_e, docId: string) => {
      const doc = getDocument(db, docId);
      let folder = getSetting(db, 'paperFolder');
      if (!folder || !existsSync(folder)) folder = await choosePaperFolder(db, getWindow());
      if (!folder) return null;
      if (samePath(dirname(doc.path), folder)) return doc;
      await mkdir(folder, { recursive: true });
      const target = uniquePath(join(folder, basename(doc.path)), doc.path);
      await moveFile(doc.path, target);
      return updateDocPath(db, docId, target);
    });
  },
};
