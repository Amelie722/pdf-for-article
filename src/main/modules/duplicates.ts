// 같은 논문 중복 찾기.
// - 확실(파일 내용이 같음): 문서 ID(SHA-256)가 같으므로 documents.openDocument가 처음부터 한 항목으로 묶는다
// - DOI가 같음: 같은 논문일 가능성이 높다. 다만 번역본처럼 DOI를 같이 쓰는 다른 문서도 있어 고르게 한다
// - 정규화한 제목 + 제1저자 성 + 연도가 같음 (DOI 없는 한국 논문 포함): 의심
// 제목만 비슷한 경우는 막지 않는다 (학회 발표문과 학술지 확장판처럼 다른 논문일 수 있음).
// "다른 논문임"으로 표시한 쌍은 duplicate_dismissed에 두고 다시 묻지 않는다.
import { Channels, type Author, type DuplicateGroup, type DuplicateMatch } from '../../shared/types';
import type { Db } from '../db';
import { ACTIVE_DOC } from './documents';
import type { MainModule } from './types';

/** 비교용 제목: 대소문자·띄어쓰기·문장 부호·전각/반각 차이를 없앤다 */
export const normTitle = (t: string) => t.normalize('NFKC').toLowerCase().replace(/[^a-z0-9가-힣]/g, '');
const normDoi = (d: string) => d.trim().toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '').replace(/^doi:\s*/, '');
const firstFamily = (authors: Author[]) => normTitle(authors[0]?.family ?? '');

interface Row {
  id: string;
  path: string;
  file_name: string;
  is_paper: number | null;
  doi: string | null;
  title: string | null;
  authors: string | null;
  year: number | null;
}

interface Bib {
  doi: string;
  title: string;
  authors: Author[];
  year: number | null;
}

const bibOf = (r: Row): Bib => ({ doi: r.doi ?? '', title: r.title ?? '', authors: JSON.parse(r.authors || '[]'), year: r.year });

/** 두 서지가 같은 논문으로 보이는 수준 (아니면 null) */
function matchLevel(a: Bib, b: Bib): DuplicateMatch['level'] | null {
  if (a.doi && b.doi && normDoi(a.doi) === normDoi(b.doi)) return 'doi';
  const ta = normTitle(a.title);
  // 너무 짧은 제목("서론" 등)은 우연히 같을 수 있어 보지 않는다
  if (ta.length < 8 || ta !== normTitle(b.title)) return null;
  const fa = firstFamily(a.authors);
  const fb = firstFamily(b.authors);
  if (!fa || fa !== fb) return null;
  if (a.year && b.year && a.year !== b.year) return null;
  return 'title';
}

function rows(db: Db): Row[] {
  return db.all<Row>(
    `SELECT d.id, d.path, d.file_name, p.is_paper, p.doi, p.title, p.authors, p.year
       FROM documents d JOIN papers p ON p.doc_id = d.id WHERE d.${ACTIVE_DOC} AND p.is_paper = 1`,
  );
}

function dismissed(db: Db): Set<string> {
  return new Set(db.all<{ a: string; b: string }>('SELECT a, b FROM duplicate_dismissed').map((r) => `${r.a}|${r.b}`));
}
const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);

export function findDuplicates(db: Db, docId: string, bib?: Bib): DuplicateMatch[] {
  const all = rows(db);
  const self = bib ?? (all.find((r) => r.id === docId) ? bibOf(all.find((r) => r.id === docId)!) : null);
  if (!self) return [];
  const skip = dismissed(db);
  const counts = new Map(
    db
      .all<{ doc_id: string; n: number; notes: number }>(
        `SELECT doc_id, COUNT(*) AS n, SUM(CASE WHEN note <> '' THEN 1 ELSE 0 END) AS notes FROM annotations WHERE side <> 'ko' OR link_id IS NULL GROUP BY doc_id`,
      )
      .map((r) => [r.doc_id, r]),
  );
  const out: DuplicateMatch[] = [];
  for (const r of all) {
    if (r.id === docId || skip.has(pairKey(r.id, docId))) continue;
    const level = matchLevel(self, bibOf(r));
    if (!level) continue;
    const c = counts.get(r.id);
    out.push({ docId: r.id, title: r.title || r.file_name, path: r.path, annotationCount: Number(c?.n ?? 0), noteCount: Number(c?.notes ?? 0), level });
  }
  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === 'doi' ? -1 : 1));
}

/** 라이브러리 안의 중복 의심 묶음 (서로 이어진 것끼리 한 묶음) */
export function duplicateGroups(db: Db): DuplicateGroup[] {
  const all = rows(db);
  const skip = dismissed(db);
  const parent = new Map<string, string>(all.map((r) => [r.id, r.id]));
  const find = (x: string): string => (parent.get(x) === x ? x : find(parent.get(x)!));
  const doiPairs: string[] = [];
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++) {
      if (skip.has(pairKey(all[i].id, all[j].id))) continue;
      const level = matchLevel(bibOf(all[i]), bibOf(all[j]));
      if (!level) continue;
      parent.set(find(all[i].id), find(all[j].id));
      if (level === 'doi') doiPairs.push(all[i].id);
    }
  const groups = new Map<string, string[]>();
  for (const r of all) {
    const g = find(r.id);
    groups.set(g, [...(groups.get(g) ?? []), r.id]);
  }
  const doiRoots = new Set(doiPairs.map(find));
  return [...groups.entries()].filter(([, ids]) => ids.length > 1).map(([g, ids]) => ({ level: doiRoots.has(g) ? 'doi' : 'title', docIds: ids }));
}

export const duplicatesModule: MainModule = {
  id: 'duplicates',
  setup({ db, handle }) {
    handle(Channels.findDuplicates, (_e, docId: string, bib?: Bib) => findDuplicates(db, docId, bib));
    handle(Channels.duplicateGroups, () => duplicateGroups(db));
    handle(Channels.dismissDuplicate, (_e, docIds: string[]) => {
      for (let i = 0; i < docIds.length; i++)
        for (let j = i + 1; j < docIds.length; j++) {
          const [a, b] = docIds[i] < docIds[j] ? [docIds[i], docIds[j]] : [docIds[j], docIds[i]];
          db.run('INSERT OR IGNORE INTO duplicate_dismissed (a, b) VALUES (?, ?)', [a, b]);
        }
    });
  },
};
