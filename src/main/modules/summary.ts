// 논문 요약: 서지를 가져올 때 본문에서 연구배경·이론적 배경·연구방법·연구절차·의외의 결과를 뽑고,
// "이 연구의 의의"와 "내 연구와 이어지는 지점"을 제안한다 (제안은 사용자가 [메모에 넣기]를 눌러야 메모에 들어간다).
// - 재료: 문서 MD(쪽 표시·참고문헌 제외)가 있으면 그것, 없으면 화면이 보낸 PDF 글([p.N] 표시)
// - 본문에 없는 것은 지어내지 않게 하고, 항목마다 근거 쪽을 받는다
// - 사용자가 고친 항목(edited)은 다시 만들어도 덮어쓰지 않는다. 메모는 Claude가 건드리지 않는다
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Channels, SUMMARY_FIELDS, type PaperSummary, type SummaryField, type SummaryPatch } from '../../shared/types';
import { CompleteError, extractJson, makeCompleter, type Completer, type CompleteResult } from '../claude-complete';
import type { Db } from '../db';
import { loadApiKey, readSettings } from '../settings-store';
import { fromApiUsage, recordUsage } from '../usage-store';
import { paperBody } from './compare';
import { getMarkdownState } from './markdown';
import { getPaper } from './paper';
import type { MainModule } from './types';

/** 보낼 본문의 최대 글자 수 */
const MAX_CHARS = 180_000;
/** 본문에서 찾지 못한 항목에 적는 말 */
export const NOT_FOUND = '본문에서 확인 안 됨';

const SYSTEM = `너는 한국의 대학원생이 논문을 빨리 파악하도록 돕는다. 주어진 논문(<paper>)만 근거로 아래 항목을 채운다.
쓰는 말:
- 쉬운 한국어로 쓴다. 대학원 신입생이 사전 없이 읽을 수 있어야 한다.
- 어려운 전문 용어는 쉬운 말로 풀어 쓰고, 원래 용어는 괄호 안에 남긴다. 예: 스스로 배우는 힘(자기조절학습, self-regulated learning)
- 논문에 없는 내용은 절대 지어내지 않는다. 논문에서 찾을 수 없는 항목은 "${NOT_FOUND}"이라고 쓴다(목록 항목은 빈 배열).
항목:
- background: 왜 이 연구를 했는지 한 문장(60자 안팎).
- theory: 이론적 배경의 핵심 개념·이론 이름. 키워드 2~6개.
- method: 연구방법 키워드 2~6개 (연구 설계, 대상과 인원, 자료 수집 도구, 분석 방법 등. 수치는 논문에 적힌 그대로).
- procedure: 연구가 진행된 차례. 짧은 구 3~6개를 순서대로.
- surprise: 연구자의 예상이나 선행연구와 다르게 나온 결과, 가설이 기각된 결과. 한두 문장. 그런 결과가 없으면 정확히 "없음".
- pages: 항목별 근거 쪽 번호 (본문의 [p.N] 표시 기준, 항목마다 많아야 3개).
- significance: 이 연구가 왜 중요한지, 무엇을 새로 보여 주는지 2~3문장.
- connection: <my_research>가 있으면, 그 연구에 이 논문을 어떻게 쓸 수 있는지 2~3문장(인용할 만한 결과, 빌려 쓸 수 있는 도구·방법, 비교 대상 등 구체적으로). 이어지는 점이 없으면 없다고 쓴다. <my_research>가 없으면 빈 문자열.
JSON만 답한다:
{"background":"","theory":[],"method":[],"procedure":[],"surprise":"","pages":{"background":[1],"theory":[2],"method":[4],"procedure":[4],"surprise":[9]},"significance":"","connection":""}`;

interface Row {
  doc_id: string;
  background: string;
  theory: string;
  method: string;
  procedure: string;
  surprise: string;
  pages: string;
  significance: string;
  connection: string;
  memo: string;
  edited: string;
  status: string;
  error: string;
  updated_at: string;
}

/** 답이 이만큼 전혀 오지 않으면 끊는다 (끝나지 않는 요청을 계속 기다리지 않게) */
const STALL_MS = 8 * 60_000;

const LIST = new Set<SummaryField>(SUMMARY_FIELDS.filter((f) => f.list).map((f) => f.key));
const KEYS = SUMMARY_FIELDS.map((f) => f.key);
const arr = (s: string): string[] => {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};
const cleanList = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,→]|->/) : [])
    .map((x) => String(x).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((x) => x.slice(0, 120));
/** 사용자가 쓴 값: 글자는 그대로 두고 빈 항목만 뺀다 (Claude의 답과 달리 짧게 자르지 않는다) */
const userList = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean);
const userText = (v: unknown) => String(v ?? '').trim().slice(0, 20000);
const cleanText = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const empty = (docId: string): PaperSummary => ({
  docId,
  background: '',
  theory: [],
  method: [],
  procedure: [],
  surprise: '',
  pages: {},
  significance: '',
  connection: '',
  memo: '',
  edited: [],
  status: 'none',
  error: '',
  updatedAt: '',
});

const toSummary = (r: Row): PaperSummary => {
  let pages: PaperSummary['pages'] = {};
  try {
    pages = JSON.parse(r.pages || '{}') ?? {};
  } catch {
    pages = {};
  }
  return {
    docId: r.doc_id,
    background: r.background,
    theory: arr(r.theory),
    method: arr(r.method),
    procedure: arr(r.procedure),
    surprise: r.surprise,
    pages,
    significance: r.significance,
    connection: r.connection,
    memo: r.memo,
    edited: arr(r.edited).filter((k): k is SummaryField => KEYS.includes(k as SummaryField)),
    status: r.status === 'ok' || r.status === 'error' ? r.status : 'none',
    error: r.error,
    updatedAt: r.updated_at,
  };
};

export function getSummary(db: Db, docId: string): PaperSummary {
  const r = db.get<Row>('SELECT * FROM paper_summaries WHERE doc_id = ?', [docId]);
  return r ? toSummary(r) : empty(docId);
}

function save(db: Db, s: PaperSummary): PaperSummary {
  db.run(
    `INSERT INTO paper_summaries (doc_id, background, theory, method, procedure, surprise, pages, significance, connection, memo, edited, status, error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(doc_id) DO UPDATE SET background = excluded.background, theory = excluded.theory, method = excluded.method, procedure = excluded.procedure,
       surprise = excluded.surprise, pages = excluded.pages, significance = excluded.significance, connection = excluded.connection, memo = excluded.memo,
       edited = excluded.edited, status = excluded.status, error = excluded.error, updated_at = excluded.updated_at`,
    [
      s.docId,
      s.background,
      JSON.stringify(s.theory),
      JSON.stringify(s.method),
      JSON.stringify(s.procedure),
      s.surprise,
      JSON.stringify(s.pages),
      s.significance,
      s.connection,
      s.memo,
      JSON.stringify(s.edited),
      s.status,
      s.error,
      new Date().toISOString(),
    ],
  );
  return getSummary(db, s.docId);
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 쪽 번호만 남긴다 (1 이상 정수, 많아야 3개) */
function cleanPages(v: unknown): PaperSummary['pages'] {
  const out: PaperSummary['pages'] = {};
  if (!v || typeof v !== 'object') return out;
  for (const k of KEYS) {
    const list = (v as Record<string, unknown>)[k];
    const nums = (Array.isArray(list) ? list : [list]).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n < 5000);
    if (nums.length) out[k] = [...new Set(nums)].slice(0, 3);
  }
  return out;
}

export const summaryModule: MainModule = {
  id: 'summary',
  setup({ db, handle }) {
    /** 같은 논문을 동시에 두 번 묻지 않는다 (함께 기다린다) */
    const inFlight = new Map<string, Promise<PaperSummary>>();

    handle(Channels.getSummary, (_e, docId: string) => getSummary(db, docId));

    handle(Channels.saveSummary, (_e, docId: string, patch: SummaryPatch): PaperSummary => {
      const cur = getSummary(db, docId);
      const next: PaperSummary = { ...cur };
      const edited = new Set(cur.edited);
      for (const k of KEYS) {
        if (!(k in patch)) continue;
        const v = LIST.has(k) ? userList(patch[k]) : userText(patch[k]);
        if (sameValue(v, cur[k])) continue;
        (next as unknown as Record<string, unknown>)[k] = v;
        edited.add(k);
      }
      if (typeof patch.memo === 'string') next.memo = patch.memo.slice(0, 20000);
      next.edited = [...edited];
      return save(db, next);
    });

    const body = async (docId: string, text: string): Promise<string> => {
      const md = getMarkdownState(db, docId);
      if (md?.status === 'ok' && md.path && existsSync(md.path)) {
        try {
          const t = paperBody(await readFile(md.path, 'utf8')).text;
          if (t.trim().length > 500) return t;
        } catch (err) {
          console.warn('[summary] MD를 읽지 못해 PDF 글을 씁니다', err);
        }
      }
      const t = String(text ?? '');
      return t.length > MAX_CHARS ? `${t.slice(0, MAX_CHARS)}\n\n(… 길어서 이후 생략)` : t;
    };

    const askClaude = async (completer: Completer, prompt: string): Promise<CompleteResult> => {
      let timer: NodeJS.Timeout | undefined;
      let giveUp: (err: Error) => void = () => undefined;
      const stalled = new Promise<never>((_ok, fail) => (giveUp = fail));
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          giveUp(new CompleteError('Claude의 답이 오지 않아요. 잠시 뒤 다시 눌러 보세요.', '응답이 끊김'));
          completer.abort();
        }, STALL_MS);
      };
      arm();
      try {
        return await Promise.race([completer.run(SYSTEM, prompt, arm), stalled]);
      } finally {
        clearTimeout(timer);
      }
    };

    const generate = async (docId: string, text: string): Promise<PaperSummary> => {
      const fail = (error: string) => {
        // 실패해도 이미 있는 요약·메모는 그대로 둔다
        const cur = getSummary(db, docId);
        return save(db, { ...cur, status: cur.status === 'ok' ? 'ok' : 'error', error });
      };
      const paperText = await body(docId, text);
      if (paperText.replace(/\[p\.\d+\]/g, '').trim().length < 300) return fail('이 PDF에서 글자를 읽을 수 없어 요약을 만들지 못했어요 (스캔한 그림 PDF일 수 있어요).');
      const s = readSettings(db);
      const p = getPaper(db, docId);
      const mine = s.myResearch.trim();
      const prompt =
        `<summary_request/>${s.myField.trim() ? ` 읽는 사람의 분야: ${s.myField.trim().slice(0, 100)}` : ''}\n${mine ? `<my_research>\n${mine.slice(0, 2000)}\n</my_research>\n` : ''}` +
        `<paper>\n제목: ${p?.title || '(모름)'}\n\n${paperText}\n</paper>`;
      try {
        const { text: answer, usage } = await askClaude(makeCompleter(s, loadApiKey(db)), prompt);
        if (usage) recordUsage(db, { docId, kind: 'summary', model: s.claudeModel, provider: s.claudeProvider, usage: fromApiUsage(s.claudeModel, usage) });
        const out = extractJson<Record<string, unknown>>(answer);
        // 묻는 사이에 사용자가 고쳤을 수 있으므로 지금 값을 다시 읽어 그 위에 얹는다
        const cur = getSummary(db, docId);
        const keep = new Set(cur.edited);
        const next: PaperSummary = { ...cur, status: 'ok', error: '' };
        const pages = cleanPages(out.pages);
        for (const k of KEYS) {
          if (keep.has(k)) continue;
          (next as unknown as Record<string, unknown>)[k] = LIST.has(k) ? cleanList(out[k]) : cleanText(out[k], 600) || NOT_FOUND;
          if (pages[k]) next.pages = { ...next.pages, [k]: pages[k] };
          else {
            next.pages = { ...next.pages };
            delete next.pages[k];
          }
        }
        next.significance = cleanText(out.significance, 1200);
        next.connection = mine ? cleanText(out.connection, 1200) : '';
        return save(db, next);
      } catch (err) {
        console.warn('[summary] 요약 실패', err);
        return fail(err instanceof CompleteError ? err.message : '요약을 만들지 못했어요. 잠시 뒤 다시 눌러 보세요.');
      }
    };

    handle(Channels.generateSummary, (_e, docId: string, text: string): Promise<PaperSummary> => {
      let job = inFlight.get(docId);
      if (!job) {
        job = generate(docId, text).finally(() => inFlight.delete(docId));
        inFlight.set(docId, job);
      }
      return job;
    });
  },
};
