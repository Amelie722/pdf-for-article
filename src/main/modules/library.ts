// 라이브러리 모듈: 문서 + 서지 목록, 컬렉션(폴더 트리) 관리.
import { randomUUID } from 'node:crypto';
import { Channels, Collection, LibraryItem } from '../../shared/types';
import { DocRow, toRecord } from './documents';
import { getPaper } from './paper';
import type { MainModule } from './types';

interface CollRow {
  id: string;
  name: string;
  parent_id: string | null;
  sort: number;
}

const toCollection = (r: CollRow): Collection => ({ id: r.id, name: r.name, parentId: r.parent_id, sort: r.sort });

export const libraryModule: MainModule = {
  id: 'library',
  setup({ db, handle }) {
    handle(Channels.listLibrary, (): LibraryItem[] => {
      const memberships = new Map<string, string[]>();
      for (const r of db.all<{ collection_id: string; doc_id: string }>('SELECT collection_id, doc_id FROM collection_items')) {
        if (!memberships.has(r.doc_id)) memberships.set(r.doc_id, []);
        memberships.get(r.doc_id)!.push(r.collection_id);
      }
      return db.all<DocRow>('SELECT * FROM documents ORDER BY added_at DESC').map((r) => ({
        doc: toRecord(r),
        paper: getPaper(db, r.id),
        collectionIds: memberships.get(r.id) ?? [],
      }));
    });

    handle(Channels.listCollections, () =>
      db.all<CollRow>('SELECT * FROM collections ORDER BY sort, name').map(toCollection),
    );

    handle(Channels.createCollection, (_e, name: string, parentId: string | null) => {
      const id = randomUUID();
      const sort = (db.get<{ n: number }>('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM collections')?.n ?? 1);
      db.run('INSERT INTO collections (id, name, parent_id, sort, created_at) VALUES (?, ?, ?, ?, ?)', [
        id,
        name.trim() || '새 컬렉션',
        parentId,
        sort,
        new Date().toISOString(),
      ]);
      return toCollection(db.get<CollRow>('SELECT * FROM collections WHERE id = ?', [id])!);
    });

    handle(Channels.renameCollection, (_e, id: string, name: string) => {
      if (name.trim()) db.run('UPDATE collections SET name = ? WHERE id = ?', [name.trim(), id]);
    });

    // 하위 컬렉션·소속 정보는 ON DELETE CASCADE로 함께 지워진다. 문서는 그대로.
    handle(Channels.deleteCollection, (_e, id: string) => {
      db.run('DELETE FROM collections WHERE id = ?', [id]);
    });

    handle(Channels.addToCollection, (_e, collectionId: string, docIds: string[]) => {
      const now = new Date().toISOString();
      for (const docId of docIds) {
        db.run('INSERT OR IGNORE INTO collection_items (collection_id, doc_id, added_at) VALUES (?, ?, ?)', [collectionId, docId, now]);
      }
    });

    handle(Channels.removeFromCollection, (_e, collectionId: string, docIds: string[]) => {
      for (const docId of docIds) {
        db.run('DELETE FROM collection_items WHERE collection_id = ? AND doc_id = ?', [collectionId, docId]);
      }
    });
  },
};
