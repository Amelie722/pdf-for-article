// 토큰 사용량 기록·합계 (usage 테이블). 질문·용어집·번역이 함께 쓴다.
import { randomUUID } from 'node:crypto';
import { costUsd } from '../shared/pricing';
import type { ClaudeProvider, TokenUsage, UsageKind, UsageSummary, UsageTotal } from '../shared/types';
import type { Db } from './db';

/** Anthropic usage 객체(API·Claude Code 공통 필드)를 앱 형식으로 */
export function fromApiUsage(model: string, u: any): TokenUsage {
  const t = {
    input: Number(u?.input_tokens ?? 0),
    output: Number(u?.output_tokens ?? 0),
    cacheRead: Number(u?.cache_read_input_tokens ?? 0),
    cacheWrite: Number(u?.cache_creation_input_tokens ?? 0),
  };
  return { ...t, costUsd: costUsd(model, t) };
}

export function recordUsage(
  db: Db,
  r: { docId: string | null; messageId?: string | null; kind: UsageKind; model: string; provider: ClaudeProvider; usage: TokenUsage },
): void {
  const u = r.usage;
  db.run(
    `INSERT INTO usage (id, at, doc_id, message_id, kind, model, provider, input, output, cache_read, cache_write, cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [randomUUID(), new Date().toISOString(), r.docId, r.messageId ?? null, r.kind, r.model, r.provider, u.input, u.output, u.cacheRead, u.cacheWrite, u.costUsd],
  );
}

const SUM = `COUNT(*) AS count, COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output,
  COALESCE(SUM(cache_read),0) AS cacheRead, COALESCE(SUM(cache_write),0) AS cacheWrite, COALESCE(SUM(cost_usd),0) AS costUsd`;

const total = (db: Db, where: string, params: (string | number)[]): UsageTotal =>
  db.get<UsageTotal>(`SELECT ${SUM} FROM usage WHERE ${where}`, params)!;

export function docUsage(db: Db, docId: string): UsageTotal {
  return total(db, 'doc_id = ?', [docId]);
}

export function messageUsage(db: Db, messageId: string): TokenUsage | undefined {
  const r = db.get<TokenUsage & { count: number }>(`SELECT ${SUM} FROM usage WHERE message_id = ?`, [messageId]);
  return r && r.count ? { input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, costUsd: r.costUsd } : undefined;
}

export function usageSummary(db: Db): UsageSummary {
  const now = new Date();
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const week = new Date(day);
  week.setDate(day.getDate() - ((day.getDay() + 6) % 7)); // 월요일부터
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  return {
    today: total(db, 'at >= ?', [day.toISOString()]),
    week: total(db, 'at >= ?', [week.toISOString()]),
    month: total(db, 'at >= ?', [month.toISOString()]),
    byDoc: db.all<UsageTotal & { docId: string; title: string }>(
      `SELECT u.doc_id AS docId, COALESCE(NULLIF(p.title, ''), d.file_name, '(삭제된 문서)') AS title, COUNT(*) AS count, SUM(u.input) AS input, SUM(u.output) AS output,
         SUM(u.cache_read) AS cacheRead, SUM(u.cache_write) AS cacheWrite, SUM(u.cost_usd) AS costUsd
       FROM usage u LEFT JOIN documents d ON d.id = u.doc_id LEFT JOIN papers p ON p.doc_id = u.doc_id
       WHERE u.doc_id IS NOT NULL GROUP BY u.doc_id ORDER BY SUM(u.cost_usd) DESC LIMIT 20`,
    ),
    byKind: db.all<UsageTotal & { kind: UsageKind }>(`SELECT kind, ${SUM} FROM usage GROUP BY kind ORDER BY kind`),
  };
}
