// 로컬 데이터베이스 (SQLite, sql.js 사용).
// 스키마 변경은 MIGRATIONS 배열 끝에 추가한다. 이미 적용된 항목은 수정하지 않는다.
import initSqlJs, { Database, SqlValue } from 'sql.js';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const MIGRATIONS: string[] = [
  // v1: 문서, 주석
  `CREATE TABLE documents (
     id TEXT PRIMARY KEY,
     path TEXT NOT NULL,
     file_name TEXT NOT NULL,
     added_at TEXT NOT NULL,
     last_opened_at TEXT NOT NULL
   );
   CREATE TABLE annotations (
     id TEXT PRIMARY KEY,
     doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     page INTEGER NOT NULL,
     kind TEXT NOT NULL,
     color TEXT NOT NULL,
     text TEXT NOT NULL,
     note TEXT NOT NULL DEFAULT '',
     rects TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE INDEX idx_annotations_doc ON annotations(doc_id, page);`,
  // v2: 논문 서지, 컬렉션, 설정, Claude 대화 기록
  `CREATE TABLE papers (
     doc_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
     is_paper INTEGER NOT NULL,
     score INTEGER NOT NULL DEFAULT 0,
     doi TEXT NOT NULL DEFAULT '',
     title TEXT NOT NULL DEFAULT '',
     authors TEXT NOT NULL DEFAULT '[]',
     year INTEGER,
     journal TEXT NOT NULL DEFAULT '',
     source TEXT NOT NULL DEFAULT 'pdf',
     confirmed INTEGER NOT NULL DEFAULT 0,
     prompt_state TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL
   );
   CREATE TABLE collections (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     parent_id TEXT REFERENCES collections(id) ON DELETE CASCADE,
     sort INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL
   );
   CREATE TABLE collection_items (
     collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
     doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     added_at TEXT NOT NULL,
     PRIMARY KEY (collection_id, doc_id)
   );
   CREATE TABLE settings (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );
   CREATE TABLE chat_messages (
     id TEXT PRIMARY KEY,
     doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     role TEXT NOT NULL,
     content TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX idx_chat_doc ON chat_messages(doc_id, created_at);`,
  // v3: 논문별 Claude Code 대화 세션 (이어 가기용)
  `CREATE TABLE claude_sessions (
     doc_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
     session_id TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );`,
  // v4: 토큰 사용량 기록
  `CREATE TABLE usage (
     id TEXT PRIMARY KEY,
     at TEXT NOT NULL,
     doc_id TEXT,
     message_id TEXT,
     kind TEXT NOT NULL,
     model TEXT NOT NULL,
     provider TEXT NOT NULL,
     input INTEGER NOT NULL,
     output INTEGER NOT NULL,
     cache_read INTEGER NOT NULL,
     cache_write INTEGER NOT NULL,
     cost_usd REAL NOT NULL
   );
   CREATE INDEX idx_usage_at ON usage(at);
   CREATE INDEX idx_usage_doc ON usage(doc_id);`,
  // v5: 3단계 번역 — 번역 작업(용어집·추출 결과·문장 위치), 쪽별 번역 결과, 양쪽 연결 주석
  `CREATE TABLE translations (
     doc_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
     status TEXT NOT NULL,
     options TEXT NOT NULL DEFAULT '{}',
     pages TEXT NOT NULL DEFAULT '[]',
     glossary TEXT NOT NULL DEFAULT '[]',
     out_path TEXT NOT NULL DEFAULT '',
     links TEXT NOT NULL DEFAULT '[]',
     error TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL
   );
   CREATE TABLE translation_pages (
     doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     page INTEGER NOT NULL,
     result TEXT NOT NULL,
     PRIMARY KEY (doc_id, page)
   );
   ALTER TABLE annotations ADD COLUMN side TEXT NOT NULL DEFAULT 'orig';
   ALTER TABLE annotations ADD COLUMN link_id TEXT;`,
  // v6: 분야별 내 용어집, 학술지 등재 목록, 논문 ISSN·등재 정보
  `CREATE TABLE field_glossary (
     field TEXT NOT NULL,
     term TEXT NOT NULL,
     ko TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (field, term)
   );
   CREATE TABLE journal_lists (
     id TEXT PRIMARY KEY,
     label TEXT NOT NULL,
     file_name TEXT NOT NULL,
     count INTEGER NOT NULL,
     imported_at TEXT NOT NULL
   );
   CREATE TABLE journal_list_items (
     list_id TEXT NOT NULL REFERENCES journal_lists(id) ON DELETE CASCADE,
     issn TEXT NOT NULL DEFAULT '',
     title TEXT NOT NULL DEFAULT '',
     label TEXT NOT NULL
   );
   CREATE INDEX idx_jli_issn ON journal_list_items(issn);
   CREATE INDEX idx_jli_title ON journal_list_items(title);
   ALTER TABLE papers ADD COLUMN issn TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE papers ADD COLUMN indexing TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE papers ADD COLUMN index_mode TEXT NOT NULL DEFAULT 'auto';
   ALTER TABLE papers ADD COLUMN doaj INTEGER;`,
  // v7: 중요 표시
  `ALTER TABLE documents ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;`,
  // v8: 읽기 상태(안 읽음·읽는 중·다 읽음), 마지막으로 본 쪽, 전체 쪽 수
  `ALTER TABLE documents ADD COLUMN read_status TEXT NOT NULL DEFAULT '';
   ALTER TABLE documents ADD COLUMN last_page INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE documents ADD COLUMN page_count INTEGER NOT NULL DEFAULT 0;`,
  // v9: 라이브러리에서 삭제 (기록만 숨긴다: 되돌리기·같은 PDF를 다시 넣으면 하이라이트·메모가 되살아난다)
  `ALTER TABLE documents ADD COLUMN deleted_at TEXT;`,
  // v10: 저장할 때마다 외래 키 검사가 꺼져(sql.js export) 지운 컬렉션의 소속 정보가 남은 것을 정리한다.
  // 부모를 잃은 하위 컬렉션은 지우지 않고 맨 위로 올린다 (화면에 안 보이던 것을 잃지 않게).
  `DELETE FROM collection_items WHERE collection_id NOT IN (SELECT id FROM collections) OR doc_id NOT IN (SELECT id FROM documents);
   UPDATE collections SET parent_id = NULL WHERE parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM collections);`,
  // v11: 논문 → Markdown 파일 (경로·상태·변환기 버전)
  `CREATE TABLE markdown (
     doc_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
     path TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL,
     version INTEGER NOT NULL,
     error TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL
   );`,
  // v12: "다른 논문임"으로 표시한 쌍 (a < b). 중복 의심에서 뺀다
  `CREATE TABLE duplicate_dismissed (
     a TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     b TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     PRIMARY KEY (a, b)
   );`,
  // v13: 여러 논문에 같은 질문 (논문별 답 표): 묶음·질문(열)·칸(논문 × 질문)
  `CREATE TABLE compare_sessions (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     doc_ids TEXT NOT NULL DEFAULT '[]',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE compare_questions (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL REFERENCES compare_sessions(id) ON DELETE CASCADE,
     question TEXT NOT NULL,
     sort INTEGER NOT NULL
   );
   CREATE TABLE compare_cells (
     session_id TEXT NOT NULL REFERENCES compare_sessions(id) ON DELETE CASCADE,
     question_id TEXT NOT NULL REFERENCES compare_questions(id) ON DELETE CASCADE,
     doc_id TEXT NOT NULL,
     status TEXT NOT NULL,
     answer TEXT NOT NULL DEFAULT '',
     found INTEGER NOT NULL DEFAULT 1,
     pages TEXT NOT NULL DEFAULT '[]',
     quote TEXT NOT NULL DEFAULT '',
     verify INTEGER NOT NULL DEFAULT 0,
     error TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL,
     PRIMARY KEY (question_id, doc_id)
   );`,
  // v14: 문서 언어 ('' 판별 전, ko, foreign, unknown) — 영어 논문의 번역 여부 표시용
  `ALTER TABLE documents ADD COLUMN lang TEXT NOT NULL DEFAULT '';`,
  // v15: 폴더 컬렉션 — 컬렉션에 연결한 폴더와, 그 폴더의 어느 파일(rel, key는 소문자)이 어느 문서인지
  `CREATE TABLE collection_folders (
     collection_id TEXT PRIMARY KEY REFERENCES collections(id) ON DELETE CASCADE,
     path TEXT NOT NULL,
     include_sub INTEGER NOT NULL DEFAULT 1,
     linked_at TEXT NOT NULL,
     prev_path TEXT NOT NULL DEFAULT ''
   );
   CREATE TABLE collection_folder_files (
     collection_id TEXT NOT NULL REFERENCES collection_folders(collection_id) ON DELETE CASCADE,
     key TEXT NOT NULL,
     rel TEXT NOT NULL,
     doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     size INTEGER NOT NULL,
     mtime REAL NOT NULL,
     PRIMARY KEY (collection_id, key)
   );
   CREATE INDEX idx_folder_files_doc ON collection_folder_files(doc_id);`,
  // v16: 하이라이트 번역 (사용자가 쓴 메모와 다른 칸), 같은 글을 다시 묻지 않기 위한 저장
  `ALTER TABLE annotations ADD COLUMN ko TEXT NOT NULL DEFAULT '';
   CREATE TABLE snippet_translations (
     doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     key TEXT NOT NULL,
     ko TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (doc_id, key)
   );`,
  // v17: 번역 줄 — 맡긴 번역을 한 편씩 끝까지, 앱을 다시 켜도 이어서 (끝나거나 멈추면 지운다)
  `CREATE TABLE translation_jobs (
     doc_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
     sort INTEGER NOT NULL,
     options TEXT NOT NULL DEFAULT '{}',
     created_at TEXT NOT NULL
   );`,
  // v18: "Claude가 한 변경" 기록 (바꾸기 전과 뒤의 값. 되돌리기용)
  `CREATE TABLE claude_changes (
     seq INTEGER PRIMARY KEY,
     id TEXT NOT NULL UNIQUE,
     at TEXT NOT NULL,
     summary TEXT NOT NULL,
     doc_ids TEXT NOT NULL DEFAULT '[]',
     diffs TEXT NOT NULL DEFAULT '[]',
     undone INTEGER NOT NULL DEFAULT 0
   );`,
  // v19: 논문 요약(배경·이론·방법·절차·의외의 결과, 근거 쪽), AI 제안(의의·내 연구와의 연결), 내 연구 메모
  `CREATE TABLE paper_summaries (
     doc_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
     background TEXT NOT NULL DEFAULT '',
     theory TEXT NOT NULL DEFAULT '[]',
     method TEXT NOT NULL DEFAULT '[]',
     procedure TEXT NOT NULL DEFAULT '[]',
     surprise TEXT NOT NULL DEFAULT '',
     pages TEXT NOT NULL DEFAULT '{}',
     significance TEXT NOT NULL DEFAULT '',
     connection TEXT NOT NULL DEFAULT '',
     memo TEXT NOT NULL DEFAULT '',
     edited TEXT NOT NULL DEFAULT '[]',
     status TEXT NOT NULL DEFAULT 'none',
     error TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL
   );`,
];

/** 다른 프로그램이 라이브러리 파일을 읽는 동안에는 Windows가 바꿔치기를 막는다. 잠깐이므로 다시 하면 된다 */
const isLocked = (err: unknown) => ['EPERM', 'EBUSY', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '');
/** 다시 해 보기까지 기다리는 시간 (모두 합쳐 3초쯤) */
const RETRY_MS = [10, 20, 40, 80, 160, 300, 400, 500, 700, 800];

export class Db {
  private saveTimer: NodeJS.Timeout | null = null;

  private constructor(private readonly db: Database, private readonly file: string) {}

  static async open(file: string): Promise<Db> {
    const SQL = await initSqlJs({ locateFile: (f: string) => join(__dirname, f) });
    const db = existsSync(file) ? new SQL.Database(readFileSync(file)) : new SQL.Database();
    db.exec('PRAGMA foreign_keys = ON;');
    const instance = new Db(db, file);
    instance.migrate();
    return instance;
  }

  private migrate(): void {
    const current = Number(this.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0);
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.db.exec('BEGIN;');
      this.db.exec(MIGRATIONS[v]);
      this.db.exec(`PRAGMA user_version = ${v + 1};`);
      this.db.exec('COMMIT;');
    }
    if (current < MIGRATIONS.length) this.saveNow();
  }

  all<T>(sql: string, params: SqlValue[] = []): T[] {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      const rows: T[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject() as T);
      return rows;
    } finally {
      stmt.free();
    }
  }

  get<T>(sql: string, params: SqlValue[] = []): T | undefined {
    return this.all<T>(sql, params)[0];
  }

  run(sql: string, params: SqlValue[] = []): void {
    this.db.run(sql, params);
    this.scheduleSave();
  }

  private scheduleSave(ms = 300): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.saveAsync(), ms);
  }

  /** 지금까지 바꾼 것을 파일에 다 쓸 때까지 기다린다 (실패하면 뒤에서 다시 하므로 끝없이 기다리지 않는다) */
  async flush(): Promise<void> {
    for (let i = 0; i < 5 && (this.saveTimer || this.saving); i++) {
      if (this.saving) await this.saving.catch(() => undefined);
      else await this.saveAsync();
    }
  }

  private saving: Promise<void> | null = null;
  private dirtyWhileSaving = false;
  private saveVersion = 0;

  /** 평소 저장: 파일 쓰기를 기다리지 않아 앱이 멈추지 않는다 (임시 파일에 쓰고 바꿔치기) */
  private async saveAsync(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.saving) {
      this.dirtyWhileSaving = true;
      return;
    }
    const data = this.exportBytes();
    const tmp = this.file + '.async.tmp';
    const version = ++this.saveVersion;
    this.saving = (async () => {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(tmp, data);
      for (let i = 0; ; i++) {
        // 그사이 종료 저장(saveNow)이 더 새 내용을 썼으면 덮어쓰지 않는다
        if (version !== this.saveVersion) return;
        try {
          return await rename(tmp, this.file);
        } catch (err) {
          if (!isLocked(err) || i >= RETRY_MS.length) throw err;
          await new Promise((r) => setTimeout(r, RETRY_MS[i]));
        }
      }
    })();
    try {
      await this.saving;
    } catch (err) {
      // 다음에 무언가 바꿀 때까지 저장되지 않은 채로 두지 않는다
      console.error('[db] 저장 실패. 잠시 뒤 다시 합니다', err);
      if (version === this.saveVersion) this.scheduleSave(5000);
    } finally {
      this.saving = null;
    }
    if (this.dirtyWhileSaving) {
      this.dirtyWhileSaving = false;
      this.scheduleSave();
    }
  }

  /**
   * 파일로 저장할 내용. sql.js의 export()는 내부에서 DB를 다시 열면서 PRAGMA foreign_keys를 꺼 버린다.
   * 그대로 두면 첫 저장 뒤로 ON DELETE CASCADE가 안 돼, 컬렉션을 지워도 소속 정보·하위 컬렉션이 남았다. 매번 다시 켠다.
   */
  private exportBytes(): Buffer {
    const data = Buffer.from(this.db.export());
    this.db.exec('PRAGMA foreign_keys = ON;');
    return data;
  }

  /** 임시 파일에 쓰고 바꿔치기해서, 저장 중 꺼져도 기존 파일이 깨지지 않게 한다. */
  saveNow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveVersion++;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, this.exportBytes());
    for (let i = 0; ; i++) {
      try {
        return renameSync(tmp, this.file);
      } catch (err) {
        if (!isLocked(err) || i >= RETRY_MS.length) throw err;
        // 앱을 끄는 중에도 쓰이므로 여기서는 멈춰서 기다린다
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS[i]);
      }
    }
  }
}
