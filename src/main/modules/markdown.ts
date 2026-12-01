// 논문 → Markdown 모듈 (main 쪽): MD 파일 쓰기·옮기기·상태 기록.
// 변환 자체(pdf.js로 글자·위치 읽기 → MD)는 화면(renderer)의 markdown 모듈이 한다. 이미 쓰는 pdf.js를 그대로 쓰고 Claude는 부르지 않는다.
// 파일 위치: 서지 창에서 적용한 문서는 PDF 옆에 같은 이름(.md). 번역본은 "이름(KO).pdf"라 헷갈리지 않는다.
// 아직 적용하지 않은 문서(여러 논문 질문에 꼭 필요해서 만든 것)나 그 자리에 쓸 수 없으면(권한 등) 앱 데이터 폴더의 markdown\문서ID.md에 둔다.
import { app } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { MD_CONVERTER, MD_VERSION, type MarkdownMeta, type MarkdownResult, type MarkdownSource, type MarkdownState, type MarkdownSummary } from '../../shared/markdown';
import { Channels } from '../../shared/types';
import { formatAuthor } from '../../shared/paper';
import type { Db } from '../db';
import { ACTIVE_DOC, getDocument, relocateDocument } from './documents';
import { getPaper } from './paper';
import type { MainModule } from './types';

interface MdRow {
  doc_id: string;
  path: string;
  status: string;
  version: number;
  error: string;
  updated_at: string;
}

const toState = (r: MdRow): MarkdownState => ({
  status: r.status === 'ok' || r.status === 'notext' ? r.status : 'error',
  path: r.path,
  version: r.version,
  error: r.error,
  updatedAt: r.updated_at,
});

export function getMarkdownState(db: Db, docId: string): MarkdownState | null {
  const r = db.get<MdRow>('SELECT * FROM markdown WHERE doc_id = ?', [docId]);
  return r ? toState(r) : null;
}

export function listMarkdownStates(db: Db): Map<string, MarkdownState> {
  return new Map(db.all<MdRow>('SELECT * FROM markdown').map((r) => [r.doc_id, toState(r)]));
}

/** PDF 옆의 MD 경로 */
const besidePdf = (pdfPath: string) => join(dirname(pdfPath), `${basename(pdfPath, extname(pdfPath))}.md`);
const fallbackPath = (docId: string) => join(app.getPath('userData'), 'markdown', `${docId}.md`);

/** 이 앱이 만든 MD인지 (사용자가 직접 만든 같은 이름의 .md를 덮어쓰지 않으려고) */
function isOurs(path: string): boolean {
  try {
    return readFileSync(path, 'utf8').slice(0, 2000).includes(`converter: ${MD_CONVERTER}`);
  } catch {
    return false;
  }
}

function setRow(db: Db, docId: string, s: { path: string; status: string; error?: string }): void {
  db.run(
    `INSERT INTO markdown (doc_id, path, status, version, error, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(doc_id) DO UPDATE SET path = excluded.path, status = excluded.status, version = excluded.version, error = excluded.error, updated_at = excluded.updated_at`,
    [docId, s.path, s.status, MD_VERSION, s.error ?? '', new Date().toISOString()],
  );
}

/** 라이브러리에 있는 모든 문서 (삭제한 것만 뺀다). applied: 서지 창에서 [적용]했는지 (논문·일반 문서 모두). 뒤에서 저절로 만드는 것은 적용한 문서만 */
function targets(db: Db): Array<{ id: string; title: string; file_name: string; applied: number; lang: string }> {
  return db.all(
    `SELECT d.id, COALESCE(NULLIF(p.title, ''), d.file_name) AS title, d.file_name, d.lang, COALESCE(p.confirmed, 0) AS applied FROM documents d LEFT JOIN papers p ON p.doc_id = d.id
      WHERE d.${ACTIVE_DOC} ORDER BY d.added_at DESC`,
  );
}

/** PDF가 옮겨졌으면 MD도 따라 옮긴다. 옮긴 뒤 상태를 돌려준다 */
export async function followPdf(db: Db, docId: string): Promise<MarkdownState | null> {
  const r = db.get<MdRow>('SELECT * FROM markdown WHERE doc_id = ?', [docId]);
  if (!r || r.status !== 'ok' || !r.path) return r ? toState(r) : null;
  let doc;
  try {
    doc = getDocument(db, docId);
  } catch {
    return toState(r);
  }
  const want = besidePdf(doc.path);
  if (r.path === want || r.path === fallbackPath(docId) || !existsSync(r.path) || existsSync(want)) return toState(r);
  try {
    await rename(r.path, want);
  } catch {
    // 다른 드라이브로 옮긴 경우 등: 복사 후 지우기
    try {
      await writeFile(want, await readFile(r.path));
      await unlink(r.path);
    } catch {
      return toState(r);
    }
  }
  setRow(db, docId, { path: want, status: 'ok' });
  return getMarkdownState(db, docId);
}

export const markdownModule: MainModule = {
  id: 'markdown',
  setup({ db, handle }) {
    // 아직 만들지 않았거나, 예전 변환기로 만들었거나, 파일이 없어진 문서: 적용한 것만, docIds를 주면(꼭 필요할 때) 그 문서들
    handle(Channels.markdownPending, (_e, docIds?: string[]): string[] => {
      const states = listMarkdownStates(db);
      return targets(db)
        .filter((t) => (docIds ? docIds.includes(t.id) : t.applied))
        .filter((t) => {
          const s = states.get(t.id);
          if (!s || s.version < MD_VERSION) return true;
          // 실패한 것은 앱을 켤 때마다 한 번 다시 해 본다 (그 사이 파일을 되찾았을 수 있음). 화면이 한 번 켤 때 한 번만 시도한다
          if (s.status === 'error') return true;
          return s.status === 'ok' && !existsSync(s.path);
        })
        .map((t) => t.id);
    });

    // 언어는 MD로 판별하지만(doc-language.ts), MD를 만들지 않는 문서는 화면이 파일 없이 판별해 저장한다
    handle(Channels.languagePending, (): string[] => {
      const states = listMarkdownStates(db);
      return targets(db)
        .filter((t) => !t.lang && !t.applied && states.get(t.id)?.status !== 'ok')
        .map((t) => t.id);
    });
    handle(Channels.saveLanguage, (_e, docId: string, lang: string) => {
      if (['ko', 'foreign', 'unknown'].includes(lang)) db.run("UPDATE documents SET lang = ? WHERE id = ? AND lang = ''", [lang, docId]);
    });

    handle(Channels.markdownSource, async (_e, docId: string): Promise<MarkdownSource> => {
      // 기록된 위치에 파일이 없으면 같은 내용의 파일을 찾아 위치부터 고친다
      const doc = (await relocateDocument(db, docId)) ?? getDocument(db, docId);
      // 일반 문서는 논문 판정 때 추측한 서지(제목·연도 등)가 틀리기 쉬워 쓰지 않는다 (제목은 파일 이름)
      const found = getPaper(db, docId);
      const p = found?.isPaper ? found : null;
      const meta: MarkdownMeta = {
        docId,
        isPaper: !!p,
        fileName: doc.fileName,
        title: p?.title ?? '',
        authors: (p?.authors ?? []).map(formatAuthor),
        year: p?.year ?? null,
        journal: p?.journal ?? '',
        doi: p?.doi ?? '',
      };
      let buf: Buffer;
      try {
        buf = await readFile(doc.path);
      } catch {
        throw new Error(`PDF 파일을 찾을 수 없습니다: ${doc.path}`);
      }
      return { data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), meta };
    });

    handle(Channels.saveMarkdown, async (_e, docId: string, res: MarkdownResult): Promise<MarkdownState | null> => {
      if (res.status !== 'ok' || !res.md) {
        setRow(db, docId, { path: '', status: res.status === 'notext' ? 'notext' : 'error', error: res.error ?? '' });
        return getMarkdownState(db, docId);
      }
      const doc = getDocument(db, docId);
      const old = getMarkdownState(db, docId);
      // 적용하지 않은 문서는 PDF 옆에 새로 만들지 않는다 (전에 만들어 둔 것이 있으면 그 자리에서 새로 고침)
      const applied = !!getPaper(db, docId)?.confirmed;
      let want = applied ? besidePdf(doc.path) : old?.path && existsSync(old.path) ? old.path : fallbackPath(docId);
      // 같은 이름의 .md가 이미 있는데 이 앱이 만든 것이 아니면 덮어쓰지 않는다
      if (existsSync(want) && want !== old?.path && !isOurs(want)) want = join(dirname(want), `${basename(want, '.md')} (논문 리더).md`);
      let path = want;
      try {
        await writeFile(path, res.md, 'utf8');
      } catch {
        path = fallbackPath(docId);
        try {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, res.md, 'utf8');
        } catch (err) {
          setRow(db, docId, { path: '', status: 'error', error: `MD 파일을 쓰지 못했습니다: ${err instanceof Error ? err.message : String(err)}` });
          return getMarkdownState(db, docId);
        }
      }
      // 예전 자리의 MD는 지운다 (PDF를 옮긴 뒤 새로 만든 경우)
      if (old?.path && old.path !== path && existsSync(old.path) && isOurs(old.path)) await unlink(old.path).catch(() => undefined);
      setRow(db, docId, { path, status: 'ok' });
      return getMarkdownState(db, docId);
    });

    handle(Channels.followMarkdown, (_e, docId: string) => followPdf(db, docId));

    handle(Channels.markdownSummary, (): MarkdownSummary => {
      const states = listMarkdownStates(db);
      const list = targets(db);
      const sum: MarkdownSummary = { total: list.filter((t) => t.applied).length, waiting: list.filter((t) => !t.applied && !states.has(t.id)).length, done: 0, notext: [], errors: [] };
      for (const t of list) {
        const s = states.get(t.id);
        if (!s || s.version < MD_VERSION) continue;
        // 만든 수는 적용한 문서만 센다. 글자 없음·실패는 실제로 해 본 것이므로 모두 보여 준다
        const n = t.applied ? 1 : 0;
        if (s.status === 'ok' && existsSync(s.path)) sum.done += n;
        else if (s.status === 'notext') ((sum.done += n), sum.notext.push({ docId: t.id, title: t.title }));
        else if (s.status === 'error') sum.errors.push({ docId: t.id, title: t.title, error: s.error });
      }
      return sum;
    });
  },
};
