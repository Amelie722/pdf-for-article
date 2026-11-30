// 여러 논문에 같은 질문하기 (Elicit처럼 논문별 답을 표로).
// - 행 = 논문, 열 = 질문. 칸(논문 × 질문)마다 Claude에게 따로 묻는다: 한 칸이 실패해도 나머지는 계속, 중간 취소, 실패한 칸만 다시
// - 재료: 문서 MD (쪽 표시 [p.N], 참고문헌은 뺌). 논문에 없는 내용은 "언급 없음"으로 답하게 한다
// - 답마다 근거 쪽과 짧은 원문 인용 → 화면에서 누르면 그 쪽을 열고 원문을 강조(근거 표시 재사용)
// - 자동으로 칸을 나눈 표가 있는 쪽에서 나온 수치에는 "원문 확인" 표시
import { dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import type { CompareCell, CompareDetail, CompareDoc, CompareEstimate, CompareEvent, CompareQuestion, CompareSession } from '../../shared/compare';
import { shortAuthors } from '../../shared/paper';
import { Channels } from '../../shared/types';
import { CompleteError, extractJson, makeCompleter, type Completer } from '../claude-complete';
import { loadApiKey, readSettings } from '../settings-store';
import { fromApiUsage, recordUsage } from '../usage-store';
import { getDocument } from './documents';
import { getMarkdownState } from './markdown';
import { getPaper } from './paper';
import type { MainModule } from './types';

/** 논문 한 편에서 보낼 최대 글자 수 (넘으면 뒤를 자른다) */
const MAX_CHARS = 180_000;
const TABLE_MARK = '<!-- 표: 자동으로 칸을 나눔 (틀릴 수 있음) -->';

const SYSTEM = `너는 대학원생이 여러 논문을 같은 질문으로 비교하도록 돕는다. 주어진 논문 한 편(<paper>)만 근거로 질문(<question>)에 답한다.
- 논문에 없는 내용은 절대 지어내지 않는다. 논문에서 답을 찾을 수 없으면 found는 false, answer는 "언급 없음".
- answer는 한국어로 1~3문장, 핵심만. 수치·표본 수·도구 이름 등은 논문에 적힌 그대로 쓴다.
- pages: 근거가 있는 쪽 번호 (본문의 [p.N] 표시 기준, 많아야 3개).
- quote: 근거가 되는 원문 한 구절을 논문에 적힌 그대로(번역하지 않고) 30~200자. 표에서 나온 값이면 표 제목이나 그 행.
- [표: …] 표시가 붙은 표는 자동으로 칸을 나눈 것이라 칸이 틀릴 수 있다. 표의 수치를 쓸 때는 앞뒤 본문과 맞는지 확인한다.
JSON만 답한다: {"found": true, "answer": "...", "pages": [3], "quote": "..."}`;

interface SessionRow {
  id: string;
  title: string;
  doc_ids: string;
  created_at: string;
  updated_at: string;
}
interface CellRow {
  session_id: string;
  question_id: string;
  doc_id: string;
  status: string;
  answer: string;
  found: number;
  pages: string;
  quote: string;
  verify: number;
  error: string;
}

const toSession = (r: SessionRow): CompareSession => ({ id: r.id, title: r.title, docIds: JSON.parse(r.doc_ids), createdAt: r.created_at, updatedAt: r.updated_at });
const toCell = (r: CellRow): CompareCell => ({
  sessionId: r.session_id,
  questionId: r.question_id,
  docId: r.doc_id,
  status: r.status as CompareCell['status'],
  answer: r.answer,
  found: !!r.found,
  pages: JSON.parse(r.pages || '[]'),
  quote: r.quote,
  verify: !!r.verify,
  error: r.error,
});

/** MD → 보낼 본문: 머리(YAML) 빼고, 쪽 표시는 [p.N], 참고문헌 절은 뺀다. 자동 표가 있는 쪽 번호도 돌려준다 */
export function paperBody(md: string): { text: string; tablePages: Set<number>; truncated: boolean } {
  let t = md.replace(/^---\n[\s\S]*?\n---\n/, '');
  const tablePages = new Set<number>();
  let page = 0;
  for (const line of t.split('\n')) {
    const m = line.match(/^<!-- p\.(\d+) -->$/);
    if (m) page = Number(m[1]);
    else if (line === TABLE_MARK) tablePages.add(page);
  }
  // 참고문헌 절: 그 제목부터 다음 부록 제목(또는 끝)까지 뺀다. 쪽 표시는 남긴다
  t = t.replace(/^(#{2,3} (?:\d+\.?\s*)?(?:references|bibliography|참고\s*문헌)\s*)$([\s\S]*?)(?=^#{2,3} (?:appendix|appendices|부\s*록)|(?![\s\S]))/im, (_all, _h, body: string) =>
    `## (참고문헌 생략)\n${(body.match(/^<!-- p\.\d+ -->$/gm) ?? []).join('\n')}\n`,
  );
  t = t.replace(/^<!-- p\.(\d+) -->$/gm, '[p.$1]').split(TABLE_MARK).join('[표: 자동으로 칸을 나눔, 칸이 틀릴 수 있음]');
  const truncated = t.length > MAX_CHARS;
  if (truncated) t = `${t.slice(0, MAX_CHARS)}\n\n(… 길어서 이후 생략)`;
  return { text: t, tablePages, truncated };
}

/** 지금 묻고 있는 표 */
export const running = new Map<string, { cancel: boolean; completer: Completer | null }>();

export const compareModule: MainModule = {
  id: 'compare',
  setup({ db, handle, getWindow }) {
    const now = () => new Date().toISOString();
    const session = (id: string): CompareSession => {
      const r = db.get<SessionRow>('SELECT * FROM compare_sessions WHERE id = ?', [id]);
      if (!r) throw new Error('질문 묶음을 찾을 수 없습니다.');
      return toSession(r);
    };
    const questions = (sessionId: string): CompareQuestion[] =>
      db.all<{ id: string; session_id: string; question: string; sort: number }>('SELECT * FROM compare_questions WHERE session_id = ? ORDER BY sort', [sessionId]).map((q) => ({
        id: q.id,
        sessionId: q.session_id,
        question: q.question,
        sort: q.sort,
      }));
    const cells = (sessionId: string): CompareCell[] => db.all<CellRow>('SELECT * FROM compare_cells WHERE session_id = ?', [sessionId]).map(toCell);
    const touch = (sessionId: string) => db.run('UPDATE compare_sessions SET updated_at = ? WHERE id = ?', [now(), sessionId]);

    const docInfo = (docId: string): CompareDoc => {
      let path = '';
      let fileName = '';
      try {
        const d = getDocument(db, docId);
        path = d.path;
        fileName = d.fileName;
      } catch {
        // 지운 문서
      }
      const p = getPaper(db, docId);
      const md = getMarkdownState(db, docId);
      return {
        docId,
        title: (p?.isPaper && p.title) || fileName.replace(/\.pdf$/i, '') || '(없는 문서)',
        byline: p?.isPaper ? [shortAuthors(p.authors), p.year ? `(${p.year})` : ''].filter(Boolean).join(' ') : '',
        path,
        md: md?.status === 'ok' && existsSync(md.path) ? 'ok' : md?.status === 'notext' ? 'notext' : md?.status === 'error' ? 'error' : 'missing',
      };
    };

    const saveCell = (c: CompareCell) => {
      db.run(
        `INSERT INTO compare_cells (session_id, question_id, doc_id, status, answer, found, pages, quote, verify, error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(question_id, doc_id) DO UPDATE SET status = excluded.status, answer = excluded.answer, found = excluded.found, pages = excluded.pages,
           quote = excluded.quote, verify = excluded.verify, error = excluded.error, updated_at = excluded.updated_at`,
        [c.sessionId, c.questionId, c.docId, c.status, c.answer, c.found ? 1 : 0, JSON.stringify(c.pages), c.quote, c.verify ? 1 : 0, c.error, now()],
      );
    };

    /** 물어볼 칸: 주어진 칸, 또는 답이 없는(대기·실패·건너뜀) 칸 전부 */
    const todo = (sessionId: string, only?: Array<{ questionId: string; docId: string }>) => {
      const s = session(sessionId);
      const qs = questions(sessionId);
      const have = new Map(cells(sessionId).map((c) => [`${c.questionId}|${c.docId}`, c]));
      const all = qs.flatMap((q) => s.docIds.map((docId) => ({ questionId: q.id, docId, question: q.question })));
      if (only) return all.filter((x) => only.some((o) => o.questionId === x.questionId && o.docId === x.docId));
      return all.filter((x) => have.get(`${x.questionId}|${x.docId}`)?.status !== 'done');
    };

    const bodies = new Map<string, { text: string; tablePages: Set<number> } | null>();
    const bodyOf = async (docId: string) => {
      const md = getMarkdownState(db, docId);
      if (md?.status !== 'ok' || !existsSync(md.path)) return null;
      const key = `${docId}|${md.updatedAt}`;
      if (!bodies.has(key)) bodies.set(key, paperBody(await readFile(md.path, 'utf8')));
      return bodies.get(key)!;
    };

    handle(Channels.compareCreate, (_e, docIds: string[], title: string) => {
      const id = randomUUID();
      const t = now();
      db.run('INSERT INTO compare_sessions (id, title, doc_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [id, title.trim() || '여러 논문 질문', JSON.stringify([...new Set(docIds)]), t, t]);
      return session(id);
    });
    handle(Channels.compareList, () => db.all<SessionRow>('SELECT * FROM compare_sessions ORDER BY updated_at DESC').map(toSession));
    handle(Channels.compareGet, (_e, sessionId: string): CompareDetail => {
      const s = session(sessionId);
      return { session: s, docs: s.docIds.map(docInfo), questions: questions(sessionId), cells: cells(sessionId) };
    });
    handle(Channels.compareAddQuestion, (_e, sessionId: string, question: string): CompareQuestion => {
      const id = randomUUID();
      const sort = (db.get<{ n: number }>('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM compare_questions WHERE session_id = ?', [sessionId])?.n ?? 1);
      db.run('INSERT INTO compare_questions (id, session_id, question, sort) VALUES (?, ?, ?, ?)', [id, sessionId, question.trim(), sort]);
      touch(sessionId);
      return { id, sessionId, question: question.trim(), sort };
    });
    handle(Channels.compareRemoveQuestion, (_e, questionId: string) => {
      db.run('DELETE FROM compare_cells WHERE question_id = ?', [questionId]);
      db.run('DELETE FROM compare_questions WHERE id = ?', [questionId]);
    });
    handle(Channels.compareSetDocs, (_e, sessionId: string, docIds: string[]) => {
      db.run('UPDATE compare_sessions SET doc_ids = ?, updated_at = ? WHERE id = ?', [JSON.stringify([...new Set(docIds)]), now(), sessionId]);
    });
    handle(Channels.compareRename, (_e, sessionId: string, title: string) => {
      if (title.trim()) db.run('UPDATE compare_sessions SET title = ? WHERE id = ?', [title.trim(), sessionId]);
    });
    handle(Channels.compareDelete, (_e, sessionId: string) => {
      db.run('DELETE FROM compare_sessions WHERE id = ?', [sessionId]);
    });

    handle(Channels.compareEstimate, async (_e, sessionId: string, only?: Array<{ questionId: string; docId: string }>): Promise<CompareEstimate> => {
      const list = todo(sessionId, only);
      const s = readSettings(db);
      let chars = 0;
      const missing = new Map<string, { docId: string; title: string; reason: string }>();
      for (const x of list) {
        const b = await bodyOf(x.docId);
        if (!b) {
          const d = docInfo(x.docId);
          missing.set(x.docId, { docId: x.docId, title: d.title, reason: d.md === 'notext' ? '글자가 없는 PDF(스캔본)' : d.md === 'error' ? 'PDF를 글로 바꾸지 못함' : '아직 글로 바꾸지 않음 (다시 물으면 바꿉니다)' });
          continue;
        }
        chars += b.text.length + x.question.length + SYSTEM.length;
      }
      const calls = list.filter((x) => !missing.has(x.docId)).length;
      // 어림: 영어 약 4자, 한글 약 1.5자가 1토큰 → 섞인 논문은 약 3자. 한 칸에 Claude Code 시작·답 쓰기 약 12초 + 읽기
      const tokens = Math.round(chars / 3);
      return { calls, chars, tokens, seconds: Math.round(calls * 12 + tokens / 2500), model: s.claudeModel, missing: [...missing.values()] };
    });

    // ---- 실행: 칸마다 따로, 차례로 ----
    const emit = (e: CompareEvent) => getWindow()?.webContents.send(Channels.compareEvent, e);

    handle(Channels.compareRun, async (_e, sessionId: string, only?: Array<{ questionId: string; docId: string }>) => {
      if (running.has(sessionId)) return;
      const list = todo(sessionId, only);
      const state = { cancel: false, completer: null as Completer | null };
      running.set(sessionId, state);
      const total = list.length;
      let done = 0;
      // 기다리는 칸 표시
      for (const x of list) saveCell({ sessionId, questionId: x.questionId, docId: x.docId, status: 'pending', answer: '', found: true, pages: [], quote: '', verify: false, error: '' });
      emit({ sessionId, done, total, running: true });
      void (async () => {
        const s = readSettings(db);
        try {
          for (const x of list) {
            if (state.cancel) break;
            const base: CompareCell = { sessionId, questionId: x.questionId, docId: x.docId, status: 'running', answer: '', found: true, pages: [], quote: '', verify: false, error: '' };
            const body = await bodyOf(x.docId);
            if (!body) {
              const d = docInfo(x.docId);
              const cell: CompareCell = { ...base, status: 'skipped', error: d.md === 'notext' ? '글자가 없는 PDF(스캔본)라 물을 수 없습니다' : d.md === 'error' ? 'PDF를 글로 바꾸지 못했습니다' : '아직 글로 바꾸지 않았습니다. [다시]를 누르면 바꾼 뒤 묻습니다' };
              saveCell(cell);
              emit({ sessionId, cell, done: ++done, total, running: true });
              continue;
            }
            saveCell(base);
            emit({ sessionId, cell: base, done, total, running: true });
            const d = docInfo(x.docId);
            const prompt = `<paper>\n제목: ${d.title}${d.byline ? `\n저자·연도: ${d.byline}` : ''}\n\n${body.text}\n</paper>\n\n<question>${x.question}</question>`;
            let cell: CompareCell;
            try {
              state.completer = makeCompleter(s, loadApiKey(db));
              const { text, usage } = await state.completer.run(SYSTEM, prompt);
              if (usage) recordUsage(db, { docId: x.docId, kind: 'compare', model: s.claudeModel, provider: s.claudeProvider, usage: fromApiUsage(s.claudeModel, usage) });
              const out = extractJson<{ found?: boolean; answer?: string; pages?: unknown[]; quote?: string }>(text);
              const found = out.found !== false;
              const pages = (out.pages ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 3);
              const answer = String(out.answer ?? '').trim() || (found ? '' : '언급 없음');
              cell = {
                ...base,
                status: 'done',
                found,
                answer: found ? answer : answer || '언급 없음',
                pages: found ? pages : [],
                quote: found ? String(out.quote ?? '').trim().slice(0, 400) : '',
                verify: found && /\d/.test(answer) && pages.some((p) => body.tablePages.has(p)),
              };
            } catch (err) {
              if (state.cancel) {
                cell = { ...base, status: 'pending' };
              } else {
                const msg = err instanceof CompleteError ? err.message : err instanceof Error ? `답을 읽지 못했습니다: ${err.message}` : String(err);
                cell = { ...base, status: 'error', error: msg };
              }
            } finally {
              state.completer = null;
            }
            saveCell(cell);
            touch(sessionId);
            emit({ sessionId, cell, done: ++done, total, running: true });
          }
        } finally {
          running.delete(sessionId);
          emit({ sessionId, done, total, running: false });
        }
      })();
    });

    handle(Channels.compareCancel, (_e, sessionId: string) => {
      const st = running.get(sessionId);
      if (!st) return;
      st.cancel = true;
      st.completer?.abort();
    });

    handle(Channels.compareExportCsv, async (_e, sessionId: string) => {
      const s = session(sessionId);
      const qs = questions(sessionId);
      const cs = new Map(cells(sessionId).map((c) => [`${c.questionId}|${c.docId}`, c]));
      const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
      const lines = [['논문', '저자·연도', ...qs.map((q) => q.question)].map(esc).join(',')];
      for (const docId of s.docIds) {
        const d = docInfo(docId);
        const row = qs.map((q) => {
          const c = cs.get(`${q.id}|${docId}`);
          if (!c || c.status !== 'done') return '';
          return `${c.answer}${c.pages.length ? ` (p.${c.pages.join(', ')})` : ''}${c.verify ? ' [원문 확인]' : ''}`;
        });
        lines.push([d.title, d.byline, ...row].map(esc).join(','));
      }
      const win = getWindow();
      const opts = { title: 'CSV로 저장', defaultPath: `${s.title.replace(/[\\/:*?"<>|]/g, ' ')}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] };
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (res.canceled || !res.filePath) return null;
      // 엑셀에서 한글이 깨지지 않게 BOM을 붙인다
      await writeFile(res.filePath, '﻿' + lines.join('\r\n'), 'utf8');
      return res.filePath;
    });
  },
};

