// "Claude가 한 변경" 기록과 되돌리기. 바꾸기 전과 뒤의 줄(row)을 그대로 적어 두어, 어떤 변경이든 같은 방법으로 되돌린다.
// 되돌리기 전에 지금 값이 Claude가 바꾼 그대로인지 본다. 그 뒤에 사용자가 고쳤으면 덮어쓰지 않고 알려 준다.
import { randomUUID } from 'node:crypto';
import type { SqlValue } from 'sql.js';
import type { ClaudeChange } from '../shared/types';
import type { Db } from './db';

type Row = Record<string, SqlValue>;
type Table = 'annotations' | 'collections' | 'collection_items' | 'documents' | 'papers';
export interface RowKey {
  table: Table;
  key: Record<string, string>;
}
interface Diff extends RowKey {
  before: Row | null;
  after: Row | null;
}

/** ignore: 되돌려도 되는지 볼 때 비교하지 않는 칸 (저절로 바뀌는 것). only: 이 칸만 적고 되돌린다 */
const RULES: Record<Table, { ignore: string[]; only?: string[] }> = {
  annotations: { ignore: ['updated_at', 'ko'] },
  collections: { ignore: ['sort'] },
  collection_items: { ignore: ['added_at'] },
  // 파일 위치 같은 것은 되돌리지 않는다 (파일이 실제로 움직인 것은 아니므로)
  documents: { ignore: [], only: ['id', 'starred', 'read_status', 'deleted_at'] },
  papers: { ignore: ['updated_at'] },
};
const KEEP = 500;

export const rowKey = {
  annotation: (id: string): RowKey => ({ table: 'annotations', key: { id } }),
  collection: (id: string): RowKey => ({ table: 'collections', key: { id } }),
  member: (collectionId: string, docId: string): RowKey => ({ table: 'collection_items', key: { collection_id: collectionId, doc_id: docId } }),
  document: (id: string): RowKey => ({ table: 'documents', key: { id } }),
  paper: (docId: string): RowKey => ({ table: 'papers', key: { doc_id: docId } }),
};

export class ChangeJournal {
  constructor(private readonly db: Db) {}

  private read({ table, key }: RowKey): Row | null {
    const cols = Object.keys(key);
    const row = this.db.get<Row>(`SELECT * FROM ${table} WHERE ${cols.map((c) => `${c} = ?`).join(' AND ')}`, Object.values(key));
    const only = RULES[table].only;
    if (!row || !only) return row ?? null;
    return Object.fromEntries(only.map((c) => [c, row[c]]));
  }

  /**
   * 바꾸는 일(fn)을 하고 앞뒤를 기록한다. 새로 만드는 줄은 만든 뒤에 track으로 알린다.
   * fn은 바로 끝나는 DB 작업이어야 한다 (사이에 사용자의 변경이 섞이지 않게).
   */
  async record<T>(info: { summary: string; docIds: string[] }, keys: RowKey[], fn: (track: (k: RowKey) => void) => T | Promise<T>): Promise<{ result: T; change: ClaudeChange | null }> {
    const before = new Map(keys.map((k) => [JSON.stringify(k), { k, row: this.read(k) }]));
    const result = await fn((k) => {
      if (before.has(JSON.stringify(k))) return;
      // 새로 넣은 문서를 되돌리면 지우지 않고 라이브러리에서 숨긴다 (그 뒤에 남긴 메모를 잃지 않게)
      const row = k.table === 'documents' ? { ...this.read(k), deleted_at: new Date().toISOString() } : null;
      before.set(JSON.stringify(k), { k, row });
    });
    const diffs: Diff[] = [];
    for (const { k, row } of before.values()) {
      const after = this.read(k);
      if (!row && !after) continue;
      if (row && after) {
        const changed = Object.keys(after).filter((c) => row[c] !== after[c]);
        if (!changed.some((c) => !RULES[k.table].ignore.includes(c))) continue;
        diffs.push({ ...k, before: Object.fromEntries(changed.map((c) => [c, row[c]])), after: Object.fromEntries(changed.map((c) => [c, after[c]])) });
      } else diffs.push({ ...k, before: row, after });
    }
    return { result, change: diffs.length ? this.log(info, diffs) : null };
  }

  /** 되돌릴 것이 없는 일(번역 시작, 파일 이름 바꾸기 등)도 무엇을 했는지 남긴다 */
  log(info: { summary: string; docIds: string[] }, diffs: Diff[] = []): ClaudeChange {
    const id = randomUUID();
    this.db.run('INSERT INTO claude_changes (id, at, summary, doc_ids, diffs) VALUES (?, ?, ?, ?, ?)', [id, new Date().toISOString(), info.summary, JSON.stringify(info.docIds), JSON.stringify(diffs)]);
    this.db.run('DELETE FROM claude_changes WHERE rowid NOT IN (SELECT rowid FROM claude_changes ORDER BY rowid DESC LIMIT ?)', [KEEP]);
    return this.get(id)!;
  }

  private static view(r: Row): ClaudeChange {
    return { id: String(r.id), at: String(r.at), summary: String(r.summary), docIds: JSON.parse(String(r.doc_ids)), undoable: r.diffs !== '[]', undone: !!r.undone };
  }
  get(id: string): ClaudeChange | null {
    const r = this.db.get<Row>('SELECT * FROM claude_changes WHERE id = ?', [id]);
    return r ? ChangeJournal.view(r) : null;
  }
  list(limit = 100): ClaudeChange[] {
    return this.db.all<Row>('SELECT * FROM claude_changes ORDER BY rowid DESC LIMIT ?', [limit]).map(ChangeJournal.view);
  }

  /** 되돌리거나(undo) 다시 한다(redo). 할 수 없으면 이유를 돌려주고 아무것도 바꾸지 않는다 */
  revert(id: string, redo: boolean): string {
    const r = this.db.get<Row>('SELECT * FROM claude_changes WHERE id = ?', [id]);
    if (!r || r.diffs === '[]') return '되돌릴 수 없는 일이에요.';
    if (!!r.undone !== redo) return redo ? '이미 되어 있어요.' : '이미 되돌렸어요.';
    const diffs = JSON.parse(String(r.diffs)) as Diff[];
    // 기록은 위(컬렉션)에서 아래(하위 컬렉션·소속) 순서다. 지울 때는 아래부터, 다시 만들 때는 위부터 해야 한다
    const all = diffs.map((d) => ({ d, from: redo ? d.before : d.after, to: redo ? d.after : d.before }));
    const steps = [...all.filter((x) => !x.to).reverse(), ...all.filter((x) => x.to)];
    const mine = new Set(diffs.map((d) => JSON.stringify([d.table, d.key])));

    for (const { d, from, to } of steps) {
      const now = this.read(d);
      if (!from !== !now) return '그 뒤에 지워졌거나 다시 만들어져서 되돌리지 않았어요.';
      if (from && now && Object.keys(from).some((c) => !RULES[d.table].ignore.includes(c) && from[c] !== now[c])) return '그 뒤에 바뀐 것이 있어서 덮어쓰지 않았어요.';
      if (d.table === 'collections' && !to) {
        // 만든 컬렉션을 없애는 경우: 그 뒤에 넣은 문서나 하위 컬렉션이 함께 사라지지 않게
        const extra =
          this.db.all<{ doc_id: string }>('SELECT doc_id FROM collection_items WHERE collection_id = ?', [d.key.id]).some((m) => !mine.has(JSON.stringify(['collection_items', { collection_id: d.key.id, doc_id: m.doc_id }]))) ||
          this.db.all<{ id: string }>('SELECT id FROM collections WHERE parent_id = ?', [d.key.id]).some((c) => !mine.has(JSON.stringify(['collections', { id: c.id }]))) ||
          !!this.db.get('SELECT 1 AS x FROM collection_folders WHERE collection_id = ?', [d.key.id]);
        if (extra) return '그 뒤에 이 컬렉션에 넣은 것이 있어서 되돌리지 않았어요.';
      }
      if (d.table === 'collection_items' && from === null && this.db.get('SELECT 1 AS x FROM collection_folders WHERE collection_id = ?', [d.key.collection_id]))
        return '그 뒤에 폴더와 연결된 컬렉션이라 되돌리지 않았어요.';
    }
    this.db.run('SAVEPOINT claude_revert');
    try {
      for (const { d, from, to } of steps) {
        const where = Object.keys(d.key).map((c) => `${c} = ?`).join(' AND ');
        if (!to) this.db.run(`DELETE FROM ${d.table} WHERE ${where}`, Object.values(d.key));
        else if (!from) this.db.run(`INSERT INTO ${d.table} (${Object.keys(to).join(', ')}) VALUES (${Object.keys(to).map(() => '?').join(', ')})`, Object.values(to));
        else this.db.run(`UPDATE ${d.table} SET ${Object.keys(to).map((c) => `${c} = ?`).join(', ')} WHERE ${where}`, [...Object.values(to), ...Object.values(d.key)]);
      }
      this.db.run('UPDATE claude_changes SET undone = ? WHERE id = ?', [redo ? 0 : 1, id]);
      this.db.run('RELEASE claude_revert');
      return '';
    } catch (err) {
      console.warn('[claude] 되돌리지 못함', id, err);
      this.db.run('ROLLBACK TO claude_revert');
      this.db.run('RELEASE claude_revert');
      return '관련된 문서나 컬렉션이 없어져서 되돌리지 못했어요.';
    }
  }
}
