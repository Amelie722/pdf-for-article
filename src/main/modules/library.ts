// 라이브러리 모듈: 문서 + 서지 목록, 컬렉션(폴더 트리) 관리.
import { shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DocLanguage } from '../../shared/language';
import { FOLDER_ADD_BLOCKED } from '../../shared/folders';
import type { Db } from '../db';
import { fillLanguages } from '../doc-language';
import { getLink, heldByFolder, linksChanged, listLinks, toFolder, type LinkRow } from '../folder-links';
import { listTranslations } from '../translation-state';
import { getMarkdownState, listMarkdownStates } from './markdown';
import { Channels, Collection, DeleteResult, LibraryItem } from '../../shared/types';
import { ACTIVE_DOC, DocRow, getDocument, toRecord } from './documents';
import { listPapers } from './paper';
import type { MainModule } from './types';

interface CollRow {
  id: string;
  name: string;
  parent_id: string | null;
  sort: number;
}

const toCollection = (r: CollRow, link?: LinkRow): Collection => ({ id: r.id, name: r.name, parentId: r.parent_id, sort: r.sort, folder: link ? toFolder(link) : null });

export function getCollection(db: Db, id: string): Collection | null {
  const r = db.get<CollRow>('SELECT * FROM collections WHERE id = ?', [id]);
  return r ? toCollection(r, getLink(db, id)) : null;
}

export function createCollection(db: Db, name: string, parentId: string | null): Collection {
  const id = randomUUID();
  const sort = db.get<{ n: number }>('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM collections')?.n ?? 1;
  db.run('INSERT INTO collections (id, name, parent_id, sort, created_at) VALUES (?, ?, ?, ?, ?)', [id, name.trim() || '새 컬렉션', parentId, sort, new Date().toISOString()]);
  return getCollection(db, id)!;
}

export const libraryModule: MainModule = {
  id: 'library',
  setup({ db, handle }) {
    handle(Channels.listLibrary, async (): Promise<LibraryItem[]> => {
      await fillLanguages(db);
      const memberships = new Map<string, string[]>();
      for (const r of db.all<{ collection_id: string; doc_id: string }>('SELECT collection_id, doc_id FROM collection_items')) {
        if (!memberships.has(r.doc_id)) memberships.set(r.doc_id, []);
        memberships.get(r.doc_id)!.push(r.collection_id);
      }
      type AnnRow = { doc_id: string; text: string; note: string; ko: string; color: string; page: number };
      const anns = new Map<string, AnnRow[]>();
      // 최근에 고친 것부터
      // 원문·번역에 함께 만든 주석(연결 묶음)은 한 번만 센다: 번역본 쪽 짝은 빼고, 짝 없는 번역본 주석만 넣는다
      for (const a of db.all<AnnRow>(
        `SELECT doc_id, text, note, ko, color, page FROM annotations a
         WHERE side <> 'ko' OR link_id IS NULL
            OR NOT EXISTS (SELECT 1 FROM annotations b WHERE b.link_id = a.link_id AND b.side <> 'ko')
         ORDER BY updated_at DESC`,
      )) {
        if (!anns.has(a.doc_id)) anns.set(a.doc_id, []);
        anns.get(a.doc_id)!.push(a);
      }
      const papers = listPapers(db);
      const mds = listMarkdownStates(db);
      const translations = listTranslations(db);
      return db.all<DocRow>(`SELECT * FROM documents WHERE ${ACTIVE_DOC} ORDER BY added_at DESC`).map((r) => {
        const list = anns.get(r.id) ?? [];
        const notes = list.filter((a) => a.note);
        const preview = [...notes, ...list.filter((a) => !a.note)]
          .slice(0, 3)
          .map((a) => ({ text: a.text, note: a.note, ko: a.ko, color: a.color, page: a.page }));
        return {
          doc: toRecord(r),
          paper: papers.get(r.id) ?? null,
          collectionIds: memberships.get(r.id) ?? [],
          language: (r.lang ?? '') as DocLanguage,
          translation: translations.get(r.id) ?? null,
          annotationCount: list.length,
          noteCount: notes.length,
          preview,
          annotationText: list.map((a) => `${a.text} ${a.note} ${a.ko}`).join(' '),
          markdown: mds.get(r.id) ?? null,
        };
      });
    });

    handle(Channels.listCollections, () => {
      const links = new Map(listLinks(db).map((l) => [l.collection_id, l]));
      return db.all<CollRow>('SELECT * FROM collections ORDER BY sort, name').map((r) => toCollection(r, links.get(r.id)));
    });

    handle(Channels.createCollection, (_e, name: string, parentId: string | null) => createCollection(db, name, parentId));

    handle(Channels.renameCollection, (_e, id: string, name: string) => {
      if (name.trim()) db.run('UPDATE collections SET name = ? WHERE id = ?', [name.trim(), id]);
    });

    // 하위 컬렉션·소속 정보는 ON DELETE CASCADE로 함께 지워진다. 문서는 그대로.
    handle(Channels.deleteCollection, (_e, id: string) => {
      db.run('DELETE FROM collections WHERE id = ?', [id]);
      linksChanged();
    });

    handle(Channels.addToCollection, (_e, collectionId: string, docIds: string[]) => {
      // 폴더 컬렉션의 내용은 폴더가 정한다 (화면에서도 막지만 여기서 한 번 더)
      if (getLink(db, collectionId)) throw new Error(FOLDER_ADD_BLOCKED);
      const now = new Date().toISOString();
      for (const docId of docIds) {
        db.run('INSERT OR IGNORE INTO collection_items (collection_id, doc_id, added_at) VALUES (?, ?, ?)', [collectionId, docId, now]);
      }
    });

    handle(Channels.setStarred, (_e, docIds: string[], starred: boolean) => {
      for (const id of docIds) db.run('UPDATE documents SET starred = ? WHERE id = ?', [starred ? 1 : 0, id]);
    });

    handle(Channels.revealDocument, (_e, docId: string) => {
      shell.showItemInFolder(getDocument(db, docId).path);
    });

    // 라이브러리에서 삭제: 기록은 지우지 않고 숨긴다 (되돌리기·같은 PDF를 다시 넣으면 그대로 되살아남).
    // 파일까지 지우기를 고르면 영구 삭제가 아니라 Windows 휴지통으로 보낸다. 번역본(KO) 파일도 같은 선택을 따른다.
    // (번역본 파일은 저장된 번역으로 다시 만들 수 있으므로, 되살린 뒤 번역본을 열면 새로 만들어진다)
    handle(Channels.deleteDocuments, async (_e, docIds: string[], opts: { trashFiles: boolean }): Promise<DeleteResult> => {
      const now = new Date().toISOString();
      const res: DeleteResult = { deleted: 0, trashed: 0, failed: [] };
      for (const id of docIds) {
        const row = db.get<DocRow>(`SELECT * FROM documents WHERE id = ? AND ${ACTIVE_DOC}`, [id]);
        if (!row) continue;
        db.run('UPDATE documents SET deleted_at = ? WHERE id = ?', [now, id]);
        res.deleted++;
        if (!opts?.trashFiles) continue;
        const ko = db.get<{ out_path: string }>('SELECT out_path FROM translations WHERE doc_id = ?', [id])?.out_path ?? '';
        // 논문 MD도 함께 (앱 데이터 폴더에 둔 MD는 PDF 옆 파일이 아니므로 그대로 둔다)
        const md = getMarkdownState(db, id);
        const mdBeside = md?.status === 'ok' && md.path && dirname(md.path).toLowerCase() === dirname(row.path).toLowerCase() ? md.path : '';
        for (const p of [row.path, ko, mdBeside]) {
          if (!p || !existsSync(p)) continue;
          try {
            // 시험에서는 내 휴지통을 어지르지 않게 시험 폴더 안의 가짜 휴지통으로 옮긴다
            if (process.env.PAPER_READER_FAKE_TRASH) {
              mkdirSync(process.env.PAPER_READER_FAKE_TRASH, { recursive: true });
              renameSync(p, join(process.env.PAPER_READER_FAKE_TRASH, basename(p)));
            } else await shell.trashItem(p);
            res.trashed++;
          } catch {
            res.failed.push(basename(p));
          }
        }
      }
      return res;
    });

    handle(Channels.restoreDocuments, (_e, docIds: string[]) => {
      for (const id of docIds) db.run('UPDATE documents SET deleted_at = NULL WHERE id = ?', [id]);
    });

    handle(Channels.removeFromCollection, (_e, collectionId: string, docIds: string[]) => {
      const held = heldByFolder(db, collectionId);
      for (const docId of docIds) {
        if (!held.has(docId)) db.run('DELETE FROM collection_items WHERE collection_id = ? AND doc_id = ?', [collectionId, docId]);
      }
      return { kept: docIds.filter((id) => held.has(id)).length };
    });
  },
};
