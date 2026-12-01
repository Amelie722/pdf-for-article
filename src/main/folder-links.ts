// 컬렉션과 폴더의 연결 기록. 라이브러리·추천 모듈이 함께 보는 부분만 둔다 (읽기·지켜보기는 modules/folders.ts).
import type { CollectionFolder } from '../shared/folders';
import type { Db } from './db';

export interface LinkRow {
  collection_id: string;
  path: string;
  include_sub: number;
  /** 연결할 때마다 달라지는 값. 읽는 사이에 연결이 바뀌었는지 이것으로 안다 */
  linked_at: string;
  /** [다시 연결]하기 전의 폴더. 문서 위치가 이 안을 가리키면 새 폴더로 고친다 */
  prev_path: string;
}

type FolderStatus = Pick<CollectionFolder, 'state' | 'done' | 'total' | 'unread'>;
const FRESH: FolderStatus = { state: 'waiting', done: 0, total: 0, unread: [] };
/** 지금 상태 (앱을 끄면 사라진다. 켤 때 다시 맞춰 본다) */
export const folderStates = new Map<string, FolderStatus>();
export const setFolderState = (id: string, s: Partial<FolderStatus>) => void folderStates.set(id, { ...(folderStates.get(id) ?? FRESH), ...s });

export const getLink = (db: Db, collectionId: string) => db.get<LinkRow>('SELECT * FROM collection_folders WHERE collection_id = ?', [collectionId]);
export const listLinks = (db: Db) => db.all<LinkRow>('SELECT * FROM collection_folders');

export const toFolder = (l: LinkRow): CollectionFolder => ({ path: l.path, includeSub: !!l.include_sub, ...(folderStates.get(l.collection_id) ?? FRESH) });

/** 연결된 폴더에 파일이 있어 컬렉션에서 뺄 수 없는 문서 */
export const heldByFolder = (db: Db, collectionId: string) =>
  new Set(db.all<{ doc_id: string }>('SELECT DISTINCT doc_id FROM collection_folder_files WHERE collection_id = ?', [collectionId]).map((r) => r.doc_id));

const listeners: Array<() => void> = [];
/** 연결이 다른 곳에서 없어졌을 때(컬렉션 삭제) 지켜보기를 바로 멈추게 */
export const onLinksChanged = (fn: () => void) => void listeners.push(fn);
export const linksChanged = () => listeners.forEach((fn) => fn());
