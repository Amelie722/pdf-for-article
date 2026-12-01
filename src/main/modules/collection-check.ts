// 하루 한 번 중복 점검: 겹치는 컬렉션(이름이 같거나 거의 같음, 담긴 문서가 거의 같음)과 같은 논문이 둘 이상인 것을 찾아 알린다.
// - 계산만 한다 (Claude를 부르지 않는다). 저절로 합치거나 지우지 않는다: 합치기는 사용자가 누를 때만
// - "다시 알리지 않기"로 표시한 컬렉션 쌍은 settings의 collCheckDismissed에, 논문 쌍은 duplicate_dismissed에 둔다
import { Channels, type CheckCollection, type CheckIssue, type CollectionCheck } from '../../shared/types';
import type { Db } from '../db';
import { listLinks } from '../folder-links';
import { getSetting, readSettings, setSetting } from '../settings-store';
import { ACTIVE_DOC } from './documents';
import { duplicateGroups } from './duplicates';
import type { MainModule } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
/** 담긴 문서가 이만큼 겹치면 "거의 같은 컬렉션" (둘 다 3편 이상일 때) */
const OVERLAP = 0.8;
const MIN_ITEMS = 3;

/**
 * 비교용 이름: 대소문자·띄어쓰기·전각/반각 차이만 없앤다.
 * 논문 제목용 normTitle은 기호를 모두 빼서 "C++"와 "C#"이 같은 이름이 된다
 */
const normName = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

/** 한 글자만 다른지 (오타·띄어쓰기 차이로 생긴 쌍둥이 컬렉션) */
function nearlySame(x: string, y: string): boolean {
  if (x === y) return true;
  const [a, b] = [[...x], [...y]];
  // 한 글자짜리 이름끼리는 언제나 한 글자만 다르므로 보지 않는다
  if (Math.min(a.length, b.length) < 2 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const [long, short] = a.length >= b.length ? [a, b] : [b, a];
  // 한 글자 바꿈 또는 한 글자 더함
  return long.slice(i + 1).join('') === short.slice(long.length === short.length ? i + 1 : i).join('');
}

const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);

function dismissedPairs(db: Db): Set<string> {
  try {
    const v = JSON.parse(getSetting(db, 'collCheckDismissed') || '[]');
    return new Set(Array.isArray(v) ? v.map(String) : []);
  } catch {
    return new Set();
  }
}

export function findIssues(db: Db): CheckIssue[] {
  const colls = db.all<{ id: string; name: string; parent_id: string | null }>('SELECT id, name, parent_id FROM collections ORDER BY sort, name');
  const byId = new Map(colls.map((c) => [c.id, c]));
  const pathOf = (id: string): string => {
    const names: string[] = [];
    for (let c = byId.get(id), g = 0; c && g < 20; c = c.parent_id ? byId.get(c.parent_id) : undefined, g++) names.unshift(c.name);
    return names.join(' / ');
  };
  const isAncestor = (a: string, b: string): boolean => {
    for (let c = byId.get(b), g = 0; c && g < 20; c = c.parent_id ? byId.get(c.parent_id) : undefined, g++) if (c.parent_id === a) return true;
    return false;
  };
  const members = new Map<string, Set<string>>(colls.map((c) => [c.id, new Set<string>()]));
  for (const r of db.all<{ collection_id: string; doc_id: string }>(
    `SELECT ci.collection_id, ci.doc_id FROM collection_items ci JOIN documents d ON d.id = ci.doc_id WHERE d.${ACTIVE_DOC}`,
  ))
    members.get(r.collection_id)?.add(r.doc_id);
  const linked = new Set(listLinks(db).map((l) => l.collection_id));
  const info = (id: string): CheckCollection => ({ id, name: pathOf(id), count: members.get(id)?.size ?? 0, folder: linked.has(id) });
  const skip = dismissedPairs(db);
  const issues: CheckIssue[] = [];

  for (let i = 0; i < colls.length; i++)
    for (let j = i + 1; j < colls.length; j++) {
      const [a, b] = [colls[i], colls[j]];
      const key = pairKey(a.id, b.id);
      if (skip.has(key)) continue;
      const ma = members.get(a.id)!;
      const mb = members.get(b.id)!;
      let shared = 0;
      for (const d of ma) if (mb.has(d)) shared++;
      const na = normName(a.name);
      const nb = normName(b.name);
      if (na && nb && nearlySame(na, nb)) {
        issues.push({ key, kind: 'name', a: info(a.id), b: info(b.id), shared });
        continue;
      }
      // 상위·하위 사이는 일부러 겹치게 쓰기도 하므로 보지 않는다
      if (isAncestor(a.id, b.id) || isAncestor(b.id, a.id)) continue;
      if (ma.size < MIN_ITEMS || mb.size < MIN_ITEMS) continue;
      const union = ma.size + mb.size - shared;
      if (union && shared / union >= OVERLAP) issues.push({ key, kind: 'overlap', a: info(a.id), b: info(b.id), shared });
    }

  const docs = new Map(
    db
      .all<{ id: string; file_name: string; title: string | null }>(`SELECT d.id, d.file_name, p.title FROM documents d LEFT JOIN papers p ON p.doc_id = d.id WHERE d.${ACTIVE_DOC}`)
      .map((r) => [r.id, r]),
  );
  for (const g of duplicateGroups(db)) {
    const ids = [...g.docIds].sort();
    issues.push({
      key: `paper:${ids.join('|')}`,
      kind: 'paper',
      level: g.level,
      docs: ids.map((id) => ({ docId: id, title: docs.get(id)?.title || docs.get(id)?.file_name || '(제목 없음)', fileName: docs.get(id)?.file_name ?? '' })),
    });
  }
  return issues;
}

export const collectionCheckModule: MainModule = {
  id: 'collection-check',
  setup({ db, handle }) {
    handle(Channels.runCollectionCheck, (_e, force: boolean): CollectionCheck => {
      if (!force) {
        if (!readSettings(db).collectionCheck) return { ran: false, issues: [] };
        // 자동 시험(임시 데이터 폴더)에서는 켤 때 저절로 알리지 않는다 (다른 시험의 화면을 가리지 않게)
        if (process.env.PAPER_READER_DATA_DIR && process.env.PAPER_READER_COLL_CHECK !== '1') return { ran: false, issues: [] };
        const last = Date.parse(getSetting(db, 'collCheckAt') || '');
        if (Number.isFinite(last) && Date.now() - last < DAY_MS && Date.now() >= last) return { ran: false, issues: [] };
      }
      setSetting(db, 'collCheckAt', new Date().toISOString());
      return { ran: true, issues: findIssues(db) };
    });

    handle(Channels.dismissCollectionCheck, (_e, key: string) => {
      const set = dismissedPairs(db);
      set.add(String(key));
      // 없어진 컬렉션의 기록은 버린다
      const ids = new Set(db.all<{ id: string }>('SELECT id FROM collections').map((c) => c.id));
      setSetting(db, 'collCheckDismissed', JSON.stringify([...set].filter((k) => k.split('|').every((id) => ids.has(id)))));
    });

    handle(Channels.mergeCollections, (_e, fromId: string, intoId: string) => {
      if (fromId === intoId) throw new Error('같은 컬렉션입니다.');
      const has = (id: string) => !!db.get('SELECT id FROM collections WHERE id = ?', [id]);
      if (!has(fromId) || !has(intoId)) throw new Error('컬렉션을 찾을 수 없습니다. 이미 지웠거나 합쳤을 수 있어요.');
      const linked = new Set(listLinks(db).map((l) => l.collection_id));
      // 폴더 컬렉션의 내용은 폴더가 정하므로 합칠 수 없다
      if (linked.has(fromId) || linked.has(intoId)) throw new Error('PC 폴더와 연결된 컬렉션은 합칠 수 없습니다.');
      // into가 from의 아래에 있으면 from을 지울 때 함께 지워지므로, 먼저 from의 자리(상위)로 올린다
      const from = db.get<{ parent_id: string | null }>('SELECT parent_id FROM collections WHERE id = ?', [fromId])!;
      for (let c = db.get<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM collections WHERE id = ?', [intoId]), g = 0; c && g < 20; g++) {
        if (c.parent_id === fromId) {
          db.run('UPDATE collections SET parent_id = ? WHERE id = ?', [from.parent_id, c.id]);
          break;
        }
        c = c.parent_id ? db.get<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM collections WHERE id = ?', [c.parent_id]) : undefined;
      }
      db.run('INSERT OR IGNORE INTO collection_items (collection_id, doc_id, added_at) SELECT ?, doc_id, added_at FROM collection_items WHERE collection_id = ?', [intoId, fromId]);
      db.run('UPDATE collections SET parent_id = ? WHERE parent_id = ?', [intoId, fromId]);
      db.run('DELETE FROM collection_items WHERE collection_id = ?', [fromId]);
      db.run('DELETE FROM collections WHERE id = ?', [fromId]);
    });
  },
};
