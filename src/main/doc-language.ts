// 문서 언어를 한 번만 판별해 저장한다. 재료는 만들어 둔 문서 MD (PDF를 다시 읽지 않는다).
// MD를 만들지 않는 문서(서지 적용 전)는 화면의 markdown 모듈이 파일 없이 판별해 saveLanguage로 저장한다.
// 문서 ID가 내용의 지문이라 한 번 판별하면 바뀌지 않는다. MD가 아직 없으면 생긴 뒤 목록을 읽을 때 판별한다.
import { readFile } from 'node:fs/promises';
import { detectLanguage } from '../shared/language';
import type { Db } from './db';

let job: Promise<void> | null = null;

/** 아직 판별하지 않은 문서를 모두 판별한다 (동시에 여러 번 불러도 한 번만) */
export function fillLanguages(db: Db): Promise<void> {
  job ??= (async () => {
    const rows = db.all<{ id: string; path: string }>(
      "SELECT d.id, m.path FROM documents d JOIN markdown m ON m.doc_id = d.id WHERE d.lang = '' AND d.deleted_at IS NULL AND m.status = 'ok'",
    );
    for (const r of rows) {
      try {
        db.run('UPDATE documents SET lang = ? WHERE id = ?', [detectLanguage(await readFile(r.path, 'utf8')), r.id]);
      } catch {
        // MD가 없어졌으면 다시 만들어진 뒤에 판별한다
      }
    }
  })().finally(() => (job = null));
  return job;
}
