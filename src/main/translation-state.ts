// 번역의 실제 상태: 기록만 믿지 않고 번역한 쪽 수와 번역본 파일이 있는지까지 본다 (라이브러리 표시용).
import { existsSync } from 'node:fs';
import type { TPage, TranslationBrief, TranslationStatus } from '../shared/translation';
import type { Db } from './db';

/** 번역할 글이 있는 쪽 (그림만 있거나 참고문헌만 있는 쪽은 빼고) */
export const translatable = (pages: TPage[]) => pages.filter((p) => p.blocks.some((b) => !b.skip && b.sentences.length));

/** 번역할 쪽 수. 쪽 정보가 커서 바뀌지 않았으면 다시 읽지 않는다 */
const totals = new Map<string, { size: number; total: number }>();
function totalOf(db: Db, docId: string, size: number): number {
  const known = totals.get(docId);
  if (known?.size === size) return known.total;
  const raw = db.get<{ pages: string }>('SELECT pages FROM translations WHERE doc_id = ?', [docId])?.pages ?? '[]';
  const total = translatable(JSON.parse(raw) as TPage[]).length;
  totals.set(docId, { size, total });
  return total;
}

/** 번역 줄이 지금 하고 있는 논문 (없으면 '') */
export const activeTranslation = { docId: '' };

const STATE: Partial<Record<TranslationStatus, TranslationBrief['state']>> = {
  glossary: 'glossary',
  review: 'review',
  translating: 'running',
  rendering: 'running',
  canceled: 'stopped',
  error: 'failed',
};

/** 번역을 시작했거나 맡긴 문서들의 상태. 여기 없으면 번역 안 됨 */
export function listTranslations(db: Db): Map<string, TranslationBrief> {
  const out = new Map<string, TranslationBrief>();
  for (const r of db.all<{ doc_id: string; status: TranslationStatus; out_path: string; size: number; done: number }>(
    `SELECT t.doc_id, t.status, t.out_path, LENGTH(t.pages) AS size,
            (SELECT COUNT(*) FROM translation_pages p WHERE p.doc_id = t.doc_id) AS done FROM translations t`,
  )) {
    if (r.status === 'done') {
      // 번역한 쪽이 하나도 없으면 '번역됨'이 아니다
      if (r.done) out.set(r.doc_id, { state: r.out_path && existsSync(r.out_path) ? 'done' : 'missing', donePages: r.done, totalPages: r.done });
      continue;
    }
    const state = STATE[r.status];
    if (state) out.set(r.doc_id, { state, donePages: r.done, totalPages: totalOf(db, r.doc_id, r.size) });
  }
  // 맡긴 번역: 차례를 기다리면 '대기', 하고 있는데 아직 기록이 없으면(본문 분석 중) '번역 중'
  for (const j of db.all<{ doc_id: string }>('SELECT doc_id FROM translation_jobs')) {
    const cur = out.get(j.doc_id);
    if (j.doc_id !== activeTranslation.docId) out.set(j.doc_id, { donePages: 0, totalPages: 0, ...cur, state: 'waiting' });
    else if (cur?.state !== 'glossary' && cur?.state !== 'running') out.set(j.doc_id, { donePages: 0, totalPages: 0, ...cur, state: 'running' });
  }
  return out;
}

/**
 * 번역하던 중에 앱이 꺼지면 기록이 '번역 중'으로 남는다. 켤 때는 돌고 있는 번역이 없으므로 '멈춤'으로 바로잡는다
 * (그대로 두면 끝나지 않는 '번역 중'으로 보이고, 이어서 번역할 수도 없었다).
 */
export function resetInterrupted(db: Db): void {
  db.run(
    `UPDATE translations SET status = 'canceled' WHERE status IN ('translating', 'rendering')
        OR (status = 'glossary' AND EXISTS (SELECT 1 FROM translation_pages p WHERE p.doc_id = translations.doc_id))`,
  );
  // 용어집을 만들던 중이었고 번역한 쪽이 없으면 처음부터
  db.run("UPDATE translations SET status = 'none' WHERE status = 'glossary'");
  // 번역한 쪽이 하나도 없는 '완료' 기록(분석하지 않은 논문에서 번역을 시작해 생길 수 있었다)은 완료가 아니다
  db.run("UPDATE translations SET status = 'none' WHERE status = 'done' AND NOT EXISTS (SELECT 1 FROM translation_pages p WHERE p.doc_id = translations.doc_id)");
}
