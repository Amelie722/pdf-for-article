// 논문 모듈: 논문 판정, 서지 추출(DOI → Crossref), 서지 수정, 파일 이름 변경, 논문 폴더로 이동.
import { BrowserWindow, dialog } from 'electron';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { cleanTitle, detectPaper, guessYear, normalizePdfName, parseAuthorList } from '../../shared/paper';
import { Author, Channels, DocumentRecord, PaperMeta, PaperPatch, PaperProbe, PromptState } from '../../shared/types';
import type { Db } from '../db';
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
});

export function getPaper(db: Db, docId: string): PaperMeta | null {
  const row = db.get<PaperRow>('SELECT * FROM papers WHERE doc_id = ?', [docId]);
  return row ? toMeta(row) : null;
}

function savePaper(db: Db, m: PaperMeta): PaperMeta {
  db.run(
    `INSERT INTO papers (doc_id, is_paper, score, doi, title, authors, year, journal, source, confirmed, prompt_state, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(doc_id) DO UPDATE SET is_paper = excluded.is_paper, score = excluded.score, doi = excluded.doi,
       title = excluded.title, authors = excluded.authors, year = excluded.year, journal = excluded.journal,
       source = excluded.source, confirmed = excluded.confirmed, prompt_state = excluded.prompt_state,
       updated_at = excluded.updated_at`,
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
    ],
  );
  return getPaper(db, m.docId)!;
}

const stripTags = (s: string) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

/** Crossref에서 DOI의 서지를 가져온다. 인터넷이 안 되거나 없는 DOI면 null */
export async function lookupCrossref(doi: string): Promise<Partial<PaperMeta> | null> {
  if (!doi) return null;
  try {
    const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
      headers: { 'User-Agent': 'PaperReader (desktop PDF reader)' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const msg = ((await res.json()) as { message: any }).message;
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
      source: 'crossref',
    };
  } catch (err) {
    console.warn('[paper] Crossref 조회 실패', err);
    return null;
  }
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
    handle(Channels.getPaper, (_e, docId: string) => getPaper(db, docId));

    handle(Channels.detectPaper, async (_e, docId: string, probe: PaperProbe): Promise<PaperMeta> => {
      const existing = getPaper(db, docId);
      if (existing) return existing;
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
      };
      if (d.isPaper && d.doi) {
        const found = await lookupCrossref(d.doi);
        if (found) meta = { ...meta, ...found, title: found.title || meta.title, authors: found.authors?.length ? found.authors : meta.authors };
      }
      return savePaper(db, meta);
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
      };
      return savePaper(db, { ...base, ...patch });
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
