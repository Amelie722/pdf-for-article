// 논문 모듈: 논문 판정, 서지 추출(DOI → Crossref), 서지 수정, 파일 이름 변경, 논문 폴더로 이동.
import { BrowserWindow, dialog } from 'electron';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { cleanTitle, detectPaper, findIssn, findOwnDoi, guessYear, isKoreanText, koreanAuthorsFromText, normalizePdfName, parseAuthor, parseAuthorList, titleMatchesText } from '../../shared/paper';
import { Author, Channels, DocumentRecord, PaperMeta, PaperPatch, PaperProbe, PromptState } from '../../shared/types';
import type { Db } from '../db';
import { fetchDoaj, lookupIndexing } from '../journal-index';
import { getSetting, setSetting } from '../settings-store';
import { getDocument, hasSameContent } from './documents';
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

/** 찾은 서지 + 원어 제목 (한국 논문은 Crossref에 영문 제목과 함께 한글 원제가 있기도 하다) */
type Found = Partial<PaperMeta> & { originalTitle?: string };

/** Crossref(또는 doi.org의 CSL-JSON) 응답 한 건을 서지로 */
function fromCrossref(msg: any, doi = '', source: PaperMeta['source'] = 'crossref'): Found {
  const people = (msg.author ?? []).filter((a: any) => a.family || a.given);
  // 이름만 있는 항목(기관 이름 등)은 사람 저자가 있으면 뺀다 (예: "국립공주대학교")
  const list = people.length ? people : (msg.author ?? []);
  const authors: Author[] = list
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
    issn: Array.isArray(msg.ISSN) ? msg.ISSN.map(String) : typeof msg.ISSN === 'string' ? [msg.ISSN] : [],
    source,
    originalTitle: stripTags(String((Array.isArray(msg['original-title']) ? msg['original-title'][0] : msg['original-title']) ?? '')),
  };
}

/**
 * DOI로 서지 가져오기: Crossref → 없으면 doi.org에 직접 묻는다(CSL-JSON).
 * doi.org는 DOI를 등록한 기관(KISTI·DataCite 등)에 대신 물어 주므로, Crossref에 없는 한국 학술지·arXiv DOI도 찾을 수 있다.
 */
export async function lookupDoiAny(doi: string): Promise<Found | null> {
  if (!doi) return null;
  const c = await lookupCrossref(doi);
  if (c?.title) return c;
  try {
    const res = await fetch(`https://doi.org/${encodeURI(doi)}`, {
      headers: { Accept: 'application/vnd.citationstyles.csl+json', 'User-Agent': CROSSREF_HEADERS['User-Agent'] },
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const m = (await res.json()) as any;
    return fromCrossref({ ...m, title: [m.title], 'container-title': [m['container-title'] ?? ''] }, doi);
  } catch (err) {
    console.warn('[paper] doi.org 조회 실패', err);
    return null;
  }
}

/** OpenAlex 검색: DOI가 없는 논문(학회 발표·arXiv 등)도 제목으로 찾는다. 열쇠(API 키) 없이 쓸 수 있다. */
async function searchOpenAlex(query: string): Promise<Found[]> {
  // 제목 안에서만 찾는다 (전체 검색은 낱말이 겹치는 엉뚱한 글이 많이 나옴)
  const q = new URLSearchParams({ filter: `title.search:${query.slice(0, 250).replace(/[,:|]/g, ' ')}`, per_page: '5', select: 'display_name,doi,publication_year,authorships,primary_location' });
  try {
    const res = await fetch(`https://api.openalex.org/works?${q}`, { headers: CROSSREF_HEADERS, signal: AbortSignal.timeout(12000) });
    if (!res.ok) return [];
    const items = ((await res.json()) as { results?: any[] }).results ?? [];
    return items.map((w) => ({
      doi: String(w.doi ?? '').replace(/^https?:\/\/doi\.org\//i, ''),
      title: String(w.display_name ?? ''),
      authors: (w.authorships ?? []).map((a: any) => parseAuthor(String(a.author?.display_name ?? ''))).filter((a: Author | null): a is Author => !!a),
      year: Number(w.publication_year) || null,
      journal: String(w.primary_location?.source?.display_name ?? ''),
      issn: (w.primary_location?.source?.issn ?? []).map(String),
      source: 'crossref' as const,
    }));
  } catch (err) {
    console.warn('[paper] OpenAlex 검색 실패', err);
    return [];
  }
}

/** 한국어 논문이면 한글 제목·한글 저자를 쓴다 (서지 기관은 영문·로마자만 주는 경우가 많다) */
function preferKorean(found: Found, probe: PaperProbe, pdfTitle: string): Found {
  if (!isKoreanText(probe.headText)) return found;
  const out: Found = { ...found };
  const hangul = (s?: string) => !!s && /[가-힣]/.test(s);
  if (hangul(found.originalTitle)) out.title = found.originalTitle;
  else if (hangul(pdfTitle)) out.title = pdfTitle;
  const ko = koreanAuthorsFromText(probe.headText);
  if (ko.length && (!found.authors?.length || ko.length >= Math.min(found.authors.length, 2))) out.authors = ko;
  return out;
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
  const whole = front + '\n' + probe.tailText;
  // 받아 온 서지가 이 PDF의 것인지: 제목(또는 한글 원제)이 PDF에 있어야 한다. 한글 논문은 영문 제목이 끝쪽 영문 초록에만 있기도 하다.
  const fits = (f: Found | null | undefined): boolean =>
    !!f?.title && (titleMatchesText(f.title, whole) || (!!f.originalTitle && titleMatchesText(f.originalTitle, whole)));
  const done = (f: Found) => {
    const out = preferKorean(f, probe, titleGuess);
    delete out.originalTitle;
    return out;
  };
  if (doi) {
    const found: Found | null = await lookupDoiAny(doi);
    if (found && fits(found)) return done(found);
    // 제목을 PDF 글자에서 못 찾았어도(제목이 그림인 PDF, 영문 제목이 없는 한국 논문 등)
    // 첫머리에 "DOI: …"로 적힌 이 논문 자신의 DOI면 믿는다 (참고문헌 속 DOI가 아님)
    const labeledEarly = new RegExp(`(doi\\s*[:：]?\\s*|doi\\.org/)${doi.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(front.slice(0, 6000));
    if (found?.title && labeledEarly) return done(found);
  }
  const query = titleGuess || front.slice(0, 300);
  if (!query.trim()) return null;
  const issns = findIssn(front);
  for (const issn of issns.length ? [issns[0], undefined] : [undefined]) {
    for (const cand of await searchCrossref(query, issn)) if (fits(cand)) return done(cand);
  }
  // Crossref에 없으면 OpenAlex에서 (학회 발표·arXiv 등)
  for (const cand of await searchOpenAlex(query)) if (fits(cand)) return done(cand);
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

/** Windows에서 다른 프로그램(PDF 뷰어·브라우저·백신 검사 등)이 파일을 열고 있으면 이름 변경·이동이 막힌다 */
const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES']);
/** 화면이 알아보는 표시 (renderer paper 모듈이 [다시 시도] 안내를 띄운다) */
export const FILE_BUSY = '[파일 사용 중]';

/** 잠깐 잠긴 경우(백신 검사·내려받기 마무리)를 위해 몇 번 기다렸다 다시 해 본다. 계속 잠겨 있으면 알기 쉬운 오류로 */
async function whenUnlocked<T>(path: string, fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err: any) {
      if (!LOCKED.has(err?.code)) throw err;
      if (i >= 4) throw new Error(`${FILE_BUSY} 다른 프로그램(알PDF·Acrobat·브라우저 등)이 이 PDF를 열고 있어 파일 이름을 바꾸거나 옮길 수 없습니다: ${basename(path)}`);
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
}

/** 파일을 옮긴다. 다른 드라이브면 복사 후 원본 삭제 (원본을 못 지우면 복사본을 치우고 실패로: 사본이 남지 않게) */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await whenUnlocked(from, () => rename(from, to));
  } catch (err: any) {
    if (err?.code !== 'EXDEV') throw err;
    await copyFile(from, to);
    try {
      await whenUnlocked(from, () => unlink(from));
    } catch (e) {
      await unlink(to).catch(() => undefined);
      throw e;
    }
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
        else if (isKoreanText(probe.headText)) {
          // 서지를 못 찾은 한국 논문: PDF에 적힌 한글 저자라도 쓴다
          const ko = koreanAuthorsFromText(probe.headText);
          if (ko.length) meta = { ...meta, authors: ko };
        }
      }
      // 인터넷에서 찾는 사이에 서지가 저장됐으면(뒤에서 판정하는 동안 직접 열어 [적용]한 경우) 덮어쓰지 않는다
      const meanwhile = getPaper(db, docId);
      if (!existing && meanwhile) return meanwhile;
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

    handle(Channels.lookupDoi, async (_e, doi: string) => {
      const f = await lookupDoiAny(doi.trim());
      if (f) delete f.originalTitle;
      return f;
    });
    // 서지 창의 '자동으로 다시 찾기': 저장하지 않고 찾은 결과만 돌려준다 (사용자가 보고 적용)
    handle(Channels.refindPaper, async (_e, docId: string, probe: PaperProbe) => {
      const d = detectPaper(probe);
      const cur = getPaper(db, docId);
      const titleGuess = cleanTitle(probe.info.title) || cleanTitle(probe.largestText) || cur?.title || '';
      return findBibliography(probe, d.doi || cur?.doi || '', titleGuess);
    });

    handle(Channels.renameDocument, async (_e, docId: string, fileName: string) => {
      const doc = getDocument(db, docId);
      const wanted = join(dirname(doc.path), normalizePdfName(fileName));
      // 그 이름에 내용이 똑같은 파일이 이미 있으면 "(2)" 사본을 만들지 않고 그 파일을 쓴다 (지금 파일은 지우지 않음)
      if (!samePath(wanted, doc.path) && (await hasSameContent(wanted, docId))) return updateDocPath(db, docId, wanted);
      const target = uniquePath(wanted, doc.path);
      if (target === doc.path) return doc;
      await whenUnlocked(doc.path, () => rename(doc.path, target));
      return updateDocPath(db, docId, target);
    });

    handle(Channels.moveToPaperFolder, async (_e, docId: string) => {
      const doc = getDocument(db, docId);
      let folder = getSetting(db, 'paperFolder');
      if (!folder || !existsSync(folder)) folder = await choosePaperFolder(db, getWindow());
      if (!folder) return null;
      if (samePath(dirname(doc.path), folder)) return doc;
      await mkdir(folder, { recursive: true });
      const wanted = join(folder, basename(doc.path));
      // 논문 폴더에 내용이 똑같은 파일이 이미 있으면 "(2)" 사본을 만들지 않고 그 파일을 쓴다 (옮기려던 파일은 그 자리에 둔다).
      // 예전에는 "이름 (2).pdf" 사본이 생겼고, 사용자가 사본을 지우면 기록만 남아 "파일을 찾을 수 없음"이 됐다.
      if (await hasSameContent(wanted, docId)) return updateDocPath(db, docId, wanted);
      const target = uniquePath(wanted, doc.path);
      await moveFile(doc.path, target);
      return updateDocPath(db, docId, target);
    });
  },
};
