// MCP 서버의 읽기 부분: 라이브러리 파일을 메모리로 읽어 조회만 한다. 파일에 쓰는 코드는 이 폴더에 없다.
// (앱은 저장할 때 파일 전체를 새 파일로 바꾸므로, 다른 프로그램이 쓰면 기록이 덮어써진다)
// - 앱이 꺼져 있어도 읽을 수 있다. 파일이 바뀌었을 때만 다시 읽는다.
// - 문서는 ID로만 찾고, 파일 위치·설정·API 키는 돌려주지 않는다. 라이브러리에서 지운 문서는 없는 것으로 본다.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from 'sql.js';
import type { Db } from '../main/db';
import { listTranslations } from '../main/translation-state';
import { MD_CONVERTER } from '../shared/markdown';
import { formatAuthor } from '../shared/paper';
import type { GlossaryEntry, TPage, TranslationBrief } from '../shared/translation';
import { HIGHLIGHT_COLORS, type Author } from '../shared/types';

/** 읽을 수 있는 라이브러리 형식 (이보다 예전이면 앱을 새 버전으로 한 번 켜야 한다) */
const MIN_VERSION = 17;
const MAX_MD = 30 * 1024 * 1024;
/** 한 번에 돌려주는 본문 글자 수 */
const TEXT_CHARS = 30000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… (${s.length}자 중 ${n}자)` : s);
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const parse = <T>(s: unknown, fallback: T): T => {
  try {
    return (JSON.parse(String(s)) as T) ?? fallback;
  } catch {
    return fallback;
  }
};

type Row = Record<string, SqlValue>;

export interface SearchParams {
  query?: string;
  author?: string;
  year_from?: number;
  year_to?: number;
  collection_id?: string;
  starred?: boolean;
  read_status?: 'unread' | 'reading' | 'done';
  translation?: 'none' | 'in_progress' | 'done';
  papers_only?: boolean;
  limit: number;
  offset: number;
}

export class Library {
  private sql: Promise<SqlJsStatic> | null = null;
  private cache: { key: string; db: Database } | null = null;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly dir: string,
    private readonly wasm: string,
  ) {}

  /** 파일을 통째로 메모리에 읽는다. 앱이 바꾸는 순간과 겹치면 잠깐 뒤 다시 한다 */
  private async load(): Promise<void> {
    const file = join(this.dir, 'library.sqlite');
    this.sql ??= initSqlJs({ locateFile: () => this.wasm });
    const SQL = await this.sql;
    for (let i = 0; ; i++) {
      try {
        const before = await stat(file);
        const key = `${before.mtimeMs}|${before.size}|${before.ino}`;
        if (this.cache?.key === key) return;
        const data = await readFile(file);
        const after = await stat(file);
        if (after.mtimeMs !== before.mtimeMs || data.length !== before.size || data.toString('latin1', 0, 15) !== 'SQLite format 3') throw new Error('저장하는 중');
        const db = new SQL.Database(data);
        try {
          db.exec('PRAGMA query_only = ON; SELECT COUNT(*) FROM sqlite_master;');
          const version = Number(db.exec('PRAGMA user_version')[0].values[0][0]);
          if (version < MIN_VERSION) throw new OldLibrary();
        } catch (err) {
          db.close();
          throw err;
        }
        this.cache?.db.close();
        this.cache = { key, db };
        return;
      } catch (err) {
        if (err instanceof OldLibrary) throw new Error('라이브러리가 예전 형식이에요. 논문 리더를 새 버전으로 한 번 켠 뒤에 다시 해 주세요.');
        if ((err as NodeJS.ErrnoException).code === 'ENOENT' && i >= 2) throw new Error('논문 리더의 라이브러리를 찾을 수 없어요. 앱을 한 번 켰는지, 확장 설정의 데이터 폴더가 맞는지 확인해 주세요.');
        if (i >= 7) throw new Error('라이브러리를 읽지 못했어요. 잠시 뒤 다시 해 주세요.');
        await sleep(60 * (i + 1));
      }
    }
  }

  private async fresh(): Promise<void> {
    this.loading ??= this.load().finally(() => (this.loading = null));
    await this.loading;
  }
  private all<T = Row>(sql: string, params: SqlValue[] = []): T[] {
    const st = this.cache!.db.prepare(sql);
    try {
      st.bind(params);
      const out: T[] = [];
      while (st.step()) out.push(st.getAsObject() as T);
      return out;
    } finally {
      st.free();
    }
  }
  private get<T = Row>(sql: string, params: SqlValue[] = []): T | undefined {
    return this.all<T>(sql, params)[0];
  }
  private translations(): Map<string, TranslationBrief> {
    // 앱과 같은 기준을 쓴다. 이 함수는 all/get만 부른다 (쓰기 없음)
    return listTranslations({ all: this.all.bind(this), get: this.get.bind(this) } as unknown as Db);
  }

  private doc(id: string): Row {
    const r = this.get('SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!r) throw new Error('라이브러리에 없는 문서예요. search_library로 다시 찾아 주세요.');
    return r;
  }
  private title(d: Row, p?: Row): string {
    return String((p?.is_paper && p.title) || String(d.file_name).replace(/\.pdf$/i, ''));
  }
  private paper(id: string): Row | undefined {
    return this.get('SELECT * FROM papers WHERE doc_id = ?', [id]);
  }
  private authors(p?: Row): string[] {
    return p?.is_paper ? parse<Author[]>(p.authors, []).map(formatAuthor) : [];
  }
  private head(id: string) {
    const d = this.doc(id);
    return { document_id: id, title: this.title(d, this.paper(id)) };
  }

  // ---- 목록 ----
  async search(q: SearchParams) {
    await this.fresh();
    if (q.collection_id && !this.get('SELECT 1 AS x FROM collections WHERE id = ?', [q.collection_id])) throw new Error('없는 컬렉션이에요. list_collections로 다시 찾아 주세요.');
    const papers = new Map(this.all('SELECT * FROM papers').map((p) => [String(p.doc_id), p]));
    const names = new Map(this.all('SELECT id, name FROM collections').map((c) => [String(c.id), String(c.name)]));
    const members = new Map<string, string[]>();
    for (const m of this.all('SELECT collection_id, doc_id FROM collection_items')) members.set(String(m.doc_id), [...(members.get(String(m.doc_id)) ?? []), String(m.collection_id)]);
    const marks = new Map(
      this.all(
        `SELECT doc_id, COUNT(*) AS n, SUM(note <> '') AS notes FROM annotations a WHERE side <> 'ko' OR link_id IS NULL
            OR NOT EXISTS (SELECT 1 FROM annotations b WHERE b.link_id = a.link_id AND b.side <> 'ko') GROUP BY doc_id`,
      ).map((a) => [String(a.doc_id), a]),
    );
    const mds = new Set(this.all("SELECT doc_id FROM markdown WHERE status = 'ok'").map((m) => String(m.doc_id)));
    const tr = this.translations();
    const words = squash(q.query ?? '').toLowerCase().split(' ').filter(Boolean);
    const author = q.author?.trim().toLowerCase();
    const hits = this.all('SELECT * FROM documents WHERE deleted_at IS NULL ORDER BY added_at DESC, id').flatMap((d) => {
      const id = String(d.id);
      const p = papers.get(id);
      const authors = this.authors(p);
      const year = p?.is_paper ? (p.year as number | null) : null;
      const state = tr.get(id);
      const status = d.read_status === 'reading' || d.read_status === 'done' ? d.read_status : 'unread';
      const text = [this.title(d, p), d.file_name, ...authors, year ?? '', p?.journal ?? '', p?.doi ?? ''].join(' ').toLowerCase();
      const group = !state ? 'none' : state.state === 'done' ? 'done' : 'in_progress';
      const ok =
        words.every((w) => text.includes(w)) &&
        (!author || authors.some((a) => a.toLowerCase().includes(author))) &&
        (q.year_from === undefined || (year !== null && year >= q.year_from)) &&
        (q.year_to === undefined || (year !== null && year <= q.year_to)) &&
        (!q.collection_id || !!members.get(id)?.includes(q.collection_id)) &&
        (q.starred === undefined || !!d.starred === q.starred) &&
        (!q.read_status || status === q.read_status) &&
        (!q.translation || group === q.translation) &&
        (!q.papers_only || !!p?.is_paper);
      if (!ok) return [];
      const m = marks.get(id);
      return [
        {
          document_id: id,
          title: clip(this.title(d, p), 300),
          authors: authors.length > 6 ? [...authors.slice(0, 6), `외 ${authors.length - 6}명`] : authors,
          year,
          journal: p?.is_paper ? String(p.journal) : '',
          is_paper: !!p?.is_paper,
          collections: (members.get(id) ?? []).map((c) => names.get(c)).filter(Boolean),
          starred: !!d.starred,
          read_status: status,
          last_page: Number(d.last_page ?? 0),
          pages: Number(d.page_count ?? 0),
          language: d.lang || 'unknown',
          translation: state ? { state: state.state, done_pages: state.donePages, total_pages: state.totalPages } : null,
          highlights: Number(m?.n ?? 0),
          notes: Number(m?.notes ?? 0),
          has_text: mds.has(id),
        },
      ];
    });
    return this.page(hits, q.offset, q.limit, 'documents');
  }

  private page<T>(list: T[], offset: number, limit: number, name: string) {
    const part = list.slice(offset, offset + limit);
    const next = offset + part.length;
    return { total: list.length, offset, ...(next < list.length ? { next_offset: next } : {}), [name]: part };
  }

  async collections() {
    await this.fresh();
    const linked = new Set(this.all('SELECT collection_id FROM collection_folders').map((r) => String(r.collection_id)));
    const counts = new Map(
      this.all('SELECT i.collection_id AS id, COUNT(*) AS n FROM collection_items i JOIN documents d ON d.id = i.doc_id WHERE d.deleted_at IS NULL GROUP BY i.collection_id').map((r) => [String(r.id), Number(r.n)]),
    );
    const list = this.all('SELECT id, name, parent_id FROM collections ORDER BY sort, name').map((c) => ({
      collection_id: c.id,
      name: c.name,
      parent_id: c.parent_id,
      documents: counts.get(String(c.id)) ?? 0,
      linked_to_pc_folder: linked.has(String(c.id)),
    }));
    return { total: list.length, collections: list };
  }

  async details(id: string) {
    await this.fresh();
    const d = this.doc(id);
    const p = this.paper(id);
    const md = this.get('SELECT status FROM markdown WHERE doc_id = ?', [id]);
    const state = this.translations().get(id);
    return {
      document_id: id,
      title: this.title(d, p),
      file_name: d.file_name,
      is_paper: !!p?.is_paper,
      authors: p?.is_paper ? parse<Author[]>(p.authors, []) : [],
      year: p?.is_paper ? p.year : null,
      journal: p?.is_paper ? p.journal : '',
      doi: p?.is_paper ? p.doi : '',
      indexing: p?.is_paper ? parse<string[]>(p.indexing, []) : [],
      bibliography_confirmed_by_user: !!p?.confirmed,
      collections: this.all('SELECT c.id AS collection_id, c.name FROM collections c JOIN collection_items i ON i.collection_id = c.id WHERE i.doc_id = ? ORDER BY c.sort', [id]),
      starred: !!d.starred,
      read_status: d.read_status || 'unread',
      last_page: d.last_page,
      pages: d.page_count,
      language: d.lang || 'unknown',
      added_at: d.added_at,
      has_text: md?.status === 'ok',
      translation: state ? { state: state.state, done_pages: state.donePages, total_pages: state.totalPages } : null,
    };
  }

  async highlights(q: { document_id?: string; query?: string; notes_only?: boolean; limit: number; offset: number }) {
    await this.fresh();
    if (q.document_id) this.doc(q.document_id);
    const labels: Record<string, string> = {
      ...Object.fromEntries(HIGHLIGHT_COLORS.map((c) => [c.color, c.label])),
      ...parse<Record<string, string>>(this.get("SELECT value FROM settings WHERE key = 'colorLabels'")?.value ?? '{}', {}),
    };
    const ko = new Map(this.all("SELECT link_id, text FROM annotations WHERE side = 'ko' AND link_id IS NOT NULL").map((r) => [String(r.link_id), String(r.text)]));
    const word = squash(q.query ?? '').toLowerCase();
    const list = this.all(
      `SELECT a.* FROM annotations a JOIN documents d ON d.id = a.doc_id WHERE d.deleted_at IS NULL ${q.document_id ? 'AND a.doc_id = ?' : ''}
          AND (a.side <> 'ko' OR a.link_id IS NULL OR NOT EXISTS (SELECT 1 FROM annotations b WHERE b.link_id = a.link_id AND b.side <> 'ko'))
        ORDER BY d.last_opened_at DESC, a.doc_id, a.page, a.created_at`,
      q.document_id ? [q.document_id] : [],
    )
      .map((a) => ({ a, ko: String(a.ko || (a.link_id && a.side !== 'ko' ? (ko.get(String(a.link_id)) ?? '') : '')) }))
      .filter(({ a, ko: k }) => (!q.notes_only || !!a.note) && (!word || `${a.text} ${a.note} ${k}`.toLowerCase().includes(word)));
    return {
      ...this.page(list, q.offset, q.limit, 'highlights'),
      highlights: list.slice(q.offset, q.offset + q.limit).map(({ a, ko: k }) => ({
        highlight_id: a.id,
        ...(q.document_id ? {} : this.head(String(a.doc_id))),
        page: a.page,
        color: a.color === 'none' ? null : (labels[String(a.color)] ?? '하이라이트'),
        quote: clip(String(a.text), 2000),
        translation: clip(k, 2000),
        note: clip(String(a.note), 4000),
        on_translated_copy: a.side === 'ko',
      })),
    };
  }

  // ---- 본문 (MD) ----
  private async pages(id: string): Promise<Array<{ page: number; text: string }> | { reason: string }> {
    const md = this.get('SELECT path, status FROM markdown WHERE doc_id = ?', [id]);
    const confirmed = !!this.paper(id)?.confirmed;
    if (!md) return { reason: confirmed ? '글 파일(MD)을 아직 만들지 않았어요. 앱을 켜 두면 만들어져요.' : '글 파일(MD)이 없어요. 앱의 서지 창에서 [적용]하면 만들어져요.' };
    if (md.status === 'notext') return { reason: '글자가 없는 PDF(스캔본 등)라 글 파일(MD)을 만들 수 없어요.' };
    if (md.status !== 'ok') return { reason: '앱이 PDF를 글로 바꾸지 못했어요.' };
    const path = String(md.path);
    const s = await stat(path).catch(() => null);
    if (!s?.isFile()) return { reason: '글 파일(MD)이 없어졌어요. 앱을 다시 켜면 만들어질 수 있어요.' };
    if (s.size > MAX_MD) return { reason: '글 파일(MD)이 너무 커요.' };
    const text = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
    // 기록된 위치의 파일이 정말 이 앱이 이 문서로 만든 것인지 확인한다 (다른 파일을 읽어 주지 않게)
    const head = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
    if (!path.toLowerCase().endsWith('.md') || !head.includes(`converter: ${MD_CONVERTER}`) || !head.split('\n').includes(`doc_id: ${id}`)) return { reason: '글 파일(MD)이 이 문서의 것이 아니에요.' };
    const parts = text.slice(head.length + 8).split(/^<!-- p\.(\d+) -->$/m);
    const out: Array<{ page: number; text: string }> = [];
    for (let i = 1; i < parts.length; i += 2) out.push({ page: Number(parts[i]), text: parts[i + 1].trim() });
    return out;
  }

  async text(q: { document_id: string; from_page: number; to_page?: number; offset: number }) {
    await this.fresh();
    const head = this.head(q.document_id);
    const all = await this.pages(q.document_id);
    if ('reason' in all) return { ...head, available: false, reason: all.reason };
    const last = all[all.length - 1]?.page ?? 0;
    const to = Math.min(q.to_page ?? last, last);
    const want = all.filter((p) => p.page >= q.from_page && p.page <= to);
    const out: Array<{ page: number; text: string }> = [];
    let left = TEXT_CHARS;
    let next: { from_page: number; offset: number } | undefined;
    for (const [i, p] of want.entries()) {
      const start = i === 0 ? Math.min(q.offset, p.text.length) : 0;
      const body = p.text.slice(start);
      // 쪽 중간에서 끊는 것은 한 쪽이 너무 길 때만
      if (body.length > left && out.length) {
        next = { from_page: p.page, offset: 0 };
        break;
      }
      out.push({ page: p.page, text: body.slice(0, left) });
      if (body.length > left) {
        next = { from_page: p.page, offset: start + left };
        break;
      }
      left -= body.length;
    }
    return { ...head, available: true, total_pages: last, pages: out, ...(next ? { continue_with: { ...next, to_page: to } } : {}) };
  }

  async find(q: { document_id: string; query: string; limit: number; offset: number }) {
    await this.fresh();
    const head = this.head(q.document_id);
    const all = await this.pages(q.document_id);
    if ('reason' in all) return { ...head, available: false, reason: all.reason };
    const word = squash(q.query).toLowerCase();
    const hits: Array<{ page: number; text: string }> = [];
    for (const p of all) {
      const t = squash(p.text);
      const low = t.toLowerCase();
      // 소문자로 바꾸면 길이가 달라지는 글자가 있으면 자리를 맞출 수 없어 원래 글로 찾는다
      const hay = low.length === t.length ? low : t;
      for (let at = hay.indexOf(word); at >= 0; at = hay.indexOf(word, at + word.length)) hits.push({ page: p.page, text: `${at > 150 ? '…' : ''}${t.slice(Math.max(0, at - 150), at + word.length + 150)}${at + word.length + 150 < t.length ? '…' : ''}` });
    }
    return { ...head, available: true, query: q.query, ...this.page(hits, q.offset, q.limit, 'matches') };
  }

  // ---- 번역·용어집 ----
  async translation(q: { document_id: string; from_page: number; to_page?: number; offset: number; limit: number }) {
    await this.fresh();
    const head = this.head(q.document_id);
    const state = this.translations().get(q.document_id);
    const done = new Map(this.all('SELECT page, result FROM translation_pages WHERE doc_id = ?', [q.document_id]).map((r) => [Number(r.page), parse<Record<string, string>>(r.result, {})]));
    const base = { ...head, state: state?.state ?? 'none', translated_pages: [...done.keys()].sort((a, b) => a - b) };
    if (!done.size) return { ...base, available: false, reason: '저장된 번역이 없어요.' };
    const pages = parse<TPage[]>(this.get('SELECT pages FROM translations WHERE doc_id = ?', [q.document_id])?.pages ?? '[]', []);
    const list = pages
      .filter((p) => p.page >= q.from_page && p.page <= (q.to_page ?? Infinity) && done.has(p.page))
      .flatMap((p) => p.blocks.filter((b) => !b.skip).flatMap((b) => b.sentences.map((s) => ({ page: p.page, original: clip(s.text, 1500), translation: clip(done.get(p.page)![s.id] ?? '', 1500) }))));
    return { ...base, available: true, ...this.page(list, q.offset, q.limit, 'sentences') };
  }

  async glossary(id: string) {
    await this.fresh();
    const head = this.head(id);
    const t = this.get('SELECT glossary, options FROM translations WHERE doc_id = ?', [id]);
    const field = parse<{ field?: string }>(t?.options ?? '{}', {}).field ?? '';
    const mine = field ? this.all<{ term: string; ko: string }>('SELECT term, ko FROM field_glossary WHERE field = ? ORDER BY updated_at DESC LIMIT 200', [field]) : [];
    // 분야 이름은 돌려주지 않는다 (설정의 '내 주 분야'에서 온 값일 수 있다)
    return { ...head, glossary: parse<GlossaryEntry[]>(t?.glossary ?? '[]', []).slice(0, 300), my_terms: mine };
  }

  // ---- 여러 논문 질문 ----
  async tables(q: { limit: number; offset: number }) {
    await this.fresh();
    const list = this.all(
      'SELECT s.id AS table_id, s.title, s.doc_ids, s.updated_at, (SELECT COUNT(*) FROM compare_questions c WHERE c.session_id = s.id) AS questions FROM compare_sessions s ORDER BY s.updated_at DESC',
    ).map(({ doc_ids, ...s }) => ({ ...s, documents: parse<string[]>(doc_ids, []).length }));
    return this.page(list, q.offset, q.limit, 'tables');
  }

  async table(q: { table_id: string; limit: number; offset: number }) {
    await this.fresh();
    const s = this.get('SELECT * FROM compare_sessions WHERE id = ?', [q.table_id]);
    if (!s) throw new Error('없는 질문 표예요. list_question_tables로 다시 찾아 주세요.');
    const questions = this.all('SELECT id AS question_id, question FROM compare_questions WHERE session_id = ? ORDER BY sort', [q.table_id]);
    const order = new Map(questions.map((x, i) => [String(x.question_id), i]));
    const cells = this.all('SELECT * FROM compare_cells WHERE session_id = ?', [q.table_id]);
    const docs = parse<string[]>(s.doc_ids, []).filter((id) => this.get('SELECT 1 AS x FROM documents WHERE id = ? AND deleted_at IS NULL', [id]));
    const rows = docs.map((id) => ({
      ...this.head(id),
      answers: cells
        .filter((c) => c.doc_id === id && order.has(String(c.question_id)))
        .sort((a, b) => order.get(String(a.question_id))! - order.get(String(b.question_id))!)
        .map((c) => ({
          question_id: c.question_id,
          status: c.status,
          ...(c.status === 'done' ? { answer: clip(String(c.answer), 2000), found_in_document: !!c.found, pages: parse<number[]>(c.pages, []), quote: c.quote, check_original_table: !!c.verify } : {}),
        })),
    }));
    return { table_id: s.id, title: s.title, questions, ...this.page(rows, q.offset, q.limit, 'documents') };
  }
}

class OldLibrary extends Error {}
