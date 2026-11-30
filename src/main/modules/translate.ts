// 3단계 번역 모듈: 용어집 → 쪽 단위 번역(쪽별 저장, 취소 후 이어하기) → 레이아웃 유지 번역본 PDF(원본이름(KO).pdf).
import { existsSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { EXTRACT_VERSION } from '../../shared/translation';
import type { GlossaryEntry, LiveProgress, OpenedTranslation, SentenceLink, TPage, TranslateOptions, TranslationInfo, TranslationStatus } from '../../shared/translation';
import { Channels } from '../../shared/types';
import { CompleteError, extractJson, makeCompleter, type Completer } from '../claude-complete';
import { notify } from '../notify';
import { loadApiKey, readSettings } from '../settings-store';
import { Worker } from 'node:worker_threads';
import { renderTranslation } from '../translate-render';
import { resetInterrupted, translatable } from '../translation-state';

/**
 * 번역본 PDF 만들기용 작업 스레드. 논문마다 하나를 두고 번역하는 동안 계속 쓴다
 * (원본 PDF·쪽 정보는 처음 한 번만 넘기고, 이후엔 번역문만 넘긴다). 1분 쉬면 닫는다.
 */
class RenderWorkers {
  private workers = new Map<string, { w: Worker; idle: NodeJS.Timeout | null; key: string }>();
  private seq = 0;

  render(docId: string, key: string, original: () => Promise<Uint8Array>, pages: TPage[], translated: Record<string, string>): Promise<{ bytes: Uint8Array; links: SentenceLink[] }> {
    const script = join(__dirname, 'render-worker.js');
    if (!existsSync(script)) return original().then((o) => renderTranslation(o, pages, translated));
    return this.get(docId, key, script, original, pages).then(
      (w) =>
        new Promise((resolve, reject) => {
          const id = ++this.seq;
          const onMsg = (m: { id: number; ok: boolean; bytes?: Uint8Array; links?: SentenceLink[]; error?: string }) => {
            if (m.id !== id) return;
            w.off('message', onMsg);
            w.off('error', onErr);
            this.touch(docId);
            if (m.ok) resolve({ bytes: m.bytes!, links: m.links! });
            else reject(new Error(m.error));
          };
          const onErr = (err: Error) => {
            w.off('message', onMsg);
            this.close(docId);
            reject(err);
          };
          w.on('message', onMsg);
          w.once('error', onErr);
          w.postMessage({ type: 'render', id, translated });
        }),
    );
  }

  private async get(docId: string, key: string, script: string, original: () => Promise<Uint8Array>, pages: TPage[]): Promise<Worker> {
    const cur = this.workers.get(docId);
    if (cur && cur.key === key) {
      if (cur.idle) clearTimeout(cur.idle);
      cur.idle = null;
      return cur.w;
    }
    if (cur) this.close(docId);
    const w = new Worker(script);
    w.unref();
    const bytes = await original();
    w.postMessage({ type: 'init', original: bytes, pages }, [bytes.buffer as ArrayBuffer]);
    this.workers.set(docId, { w, idle: null, key });
    return w;
  }

  private touch(docId: string): void {
    const cur = this.workers.get(docId);
    if (!cur) return;
    if (cur.idle) clearTimeout(cur.idle);
    cur.idle = setTimeout(() => this.close(docId), 60_000);
  }

  close(docId: string): void {
    const cur = this.workers.get(docId);
    if (!cur) return;
    if (cur.idle) clearTimeout(cur.idle);
    this.workers.delete(docId);
    void cur.w.terminate();
  }
}
const renderWorkers = new RenderWorkers();
import { fromApiUsage, recordUsage } from '../usage-store';
import { getDocument } from './documents';
import type { MainModule } from './types';

const GLOSSARY_SYSTEM = `당신은 학술 논문 번역을 준비하는 용어 전문가입니다.

1단계 — 분야 판정: 논문 정보(제목·학술지·키워드)와 본문 일부를 보고, 이 논문이 속한 학문 분야를 한국 학계에서 쓰는 분과 이름으로 정합니다.
  예: 교육공학, 컴퓨터교육, 인간-컴퓨터 상호작용(HCI), 교육심리학, 자연어처리, 간호학.
  <user_field>가 주어지면 그 분야를 따릅니다. <user_main_field>는 참고만 하고, 논문 분야가 분명히 다르면 논문 분야를 씁니다.

2단계 — 용어집: 한국어 번역에서 일관되게 써야 할 핵심 용어 20~50개를 고릅니다.
- 그 분야의 한국 학술지·교과서·학회에서 실제로 통용되는 번역어를 씁니다. 일반 사전식 번역이나 다른 분야의 번역어를 쓰지 않습니다.
  (예: 교육공학에서 scaffolding → 스캐폴딩, 컴퓨터교육에서 computational thinking → 컴퓨팅 사고력)
- 학술 용어는 "한국어(원문)" 형식으로 적습니다. 예: {"term": "self-regulated learning", "ko": "자기조절학습(self-regulated learning)"}
- 그 분야에서 통용되는 번역어가 없거나 원어를 그대로 쓰는 것이 관례면 원문을 그대로 둡니다. 모델명·시스템명·데이터셋명·약어·고유명사도 원문 그대로 둡니다.
- <user_glossary>에 있는 용어는 사용자가 정한 표기이므로 그대로 따르고, 논문에 나오면 목록에 포함합니다.

출력: 아래 형식의 JSON 객체 하나만 씁니다. 설명을 덧붙이지 않습니다.
{"field": "분야 이름", "terms": [{"term": "원문", "ko": "번역"}]}`;

/** 번역 규칙. 하이라이트 번역(highlight-translate.ts)도 함께 쓴다 */
export const TRANSLATE_SYSTEM = `당신은 학술 논문 전문 번역가입니다. 영어(또는 외국어) 논문 문장을 자연스러운 한국어 학술 문체로 번역합니다.
<field>에 적힌 학문 분야의 한국 학계에서 통용되는 용어와 문체를 씁니다.

입력: <sentences> 안의 JSON 배열 [{"id": "...", "text": "..."}]
출력: {"id": "번역문", ...} 형태의 JSON 객체 하나만. 입력의 모든 id를 빠짐없이 넣고, 다른 설명은 쓰지 않습니다.

번역 규칙:
- "~다" 체의 학술 문어체로 씁니다.
- <glossary>의 표기를 따릅니다. "한국어(원문)" 병기는 이 묶음에서 그 용어가 처음 나올 때만 쓰고, 이후에는 한국어만 씁니다.
- 인용 표시([12], (Smith, 2020)), 수식·변수·숫자·단위·URL은 그대로 둡니다.
- 그림·표 번호는 "그림 3", "표 2"처럼 옮깁니다.
- 문장이 줄바꿈 때문에 중간에 잘려 있어도 그 id의 글만 번역합니다 (앞뒤 문장과 합치지 않음).
- 제목·소제목·캡션은 짧고 간결하게 옮깁니다.
- 이미 한국어인 문장은 그대로 둡니다.
- 글머리 기호·특수 기호(▪, ➢, ✓ 등)는 •, -, → 처럼 흔한 비슷한 기호로 바꿔도 됩니다.
- "cell": true 인 항목은 표의 한 칸입니다. 칸이 좁으므로 짧은 명사형으로 옮기고("~다"로 끝맺지 않음), 원문 병기는 하지 않습니다.
  통계 기호(M, SD, N, t, p, F, df, α 등)와 숫자는 그대로 둡니다. Exp./Con.(실험집단/통제집단), Pre/Post(사전/사후)처럼 줄인 말은 "실험", "통제", "사전", "사후"처럼 짧게 옮깁니다.`;

/** 번역본 그리기 방식 버전. 바뀌면 예전에 만든 번역본을 저장된 번역으로 다시 그린다 (Claude 호출 없음) */
const RENDER_VERSION = 3;

/** 한 번에 보내는 양 */
const MAX_SENTENCES = 60;
const MAX_CHARS = 12000;

interface Row {
  doc_id: string;
  status: TranslationStatus;
  options: string;
  pages: string;
  glossary: string;
  out_path: string;
  links: string;
  error: string;
}

/** 문장 글 비교용 (띄어쓰기 차이 무시) */
const sameText = (s: string) => s.replace(/\s+/g, ' ').trim();

export const translateModule: MainModule = {
  id: 'translate',
  setup({ db, handle, getWindow }) {
    resetInterrupted(db);
    const jobs = new Map<string, { canceled: boolean; completer: Completer }>();
    /** 용어집을 만드는 중인 논문 */
    const preparing = new Set<string>();
    const nameOf = (docId: string) => {
      try {
        return getDocument(db, docId).fileName;
      } catch {
        return '논문';
      }
    };
    /** 실패 알림 (다른 논문을 보고 있거나 앱이 뒤에 있어도 알 수 있게) */
    const notifyFailure = (docId: string, title: string, err: unknown) =>
      notify(title, `${nameOf(docId)}\n${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`.slice(0, 250));
    /** 작업 중 실시간 진행 (DB에는 저장하지 않음) */
    const live = new Map<string, LiveProgress>();
    let lastEmit = 0;
    /** 사용자가 보고 있는 쪽: 이 쪽부터 번역한다 */
    const focus = new Map<string, number>();
    handle(Channels.focusTranslation, (_e, docId: string, page: number) => {
      focus.set(docId, page);
    });

    const row = (docId: string) => db.get<Row>('SELECT * FROM translations WHERE doc_id = ?', [docId]);
    const setRow = (docId: string, patch: Partial<Omit<Row, 'doc_id'>>) => {
      if (patch.pages !== undefined) {
        totalCache.delete(docId);
        sizeCache.delete(docId);
      }
      const cur = row(docId);
      const next = { status: 'none', options: '{}', pages: '[]', glossary: '[]', out_path: '', links: '[]', error: '', ...cur, ...patch };
      db.run(
        `INSERT INTO translations (doc_id, status, options, pages, glossary, out_path, links, error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_id) DO UPDATE SET status = excluded.status, options = excluded.options, pages = excluded.pages, glossary = excluded.glossary,
           out_path = excluded.out_path, links = excluded.links, error = excluded.error, updated_at = excluded.updated_at`,
        [docId, next.status, next.options, next.pages, next.glossary, next.out_path, next.links, next.error, new Date().toISOString()],
      );
    };

    /** 번역할 쪽 수 (쪽 정보는 커서 진행 알림마다 다시 읽지 않도록 기억) */
    const totalCache = new Map<string, number>();
    /** 쪽마다 번역할 문장 수·글자 수 (예상 시간·비용 계산용) */
    const sizeCache = new Map<string, Map<number, { sents: number; chars: number }>>();
    const sizesOf = (docId: string) => {
      if (!sizeCache.has(docId)) {
        const raw = db.get<{ pages: string }>('SELECT pages FROM translations WHERE doc_id = ?', [docId])?.pages ?? '[]';
        const m = new Map<number, { sents: number; chars: number }>();
        for (const p of translatable(JSON.parse(raw) as TPage[])) {
          const ss = p.blocks.filter((b) => !b.skip).flatMap((b) => b.sentences);
          m.set(p.page, { sents: ss.length, chars: ss.reduce((n, s) => n + s.text.length, 0) });
        }
        sizeCache.set(docId, m);
      }
      return sizeCache.get(docId)!;
    };
    /**
     * 남은 번역의 예상. 실제 번역 기록에서 맞춘 값:
     * 원문 1만 자에 약 1분, Opus 기준 약 $0.02 (출력 토큰 ≈ 글자 수의 0.7배, 입력은 대부분 캐시).
     */
    const estimateOf = (docId: string) => {
      const done = new Set(db.all<{ page: number }>('SELECT page FROM translation_pages WHERE doc_id = ?', [docId]).map((r) => r.page));
      let pages = 0;
      let sentences = 0;
      let chars = 0;
      for (const [page, v] of sizesOf(docId)) {
        if (done.has(page)) continue;
        pages++;
        sentences += v.sents;
        chars += v.chars;
      }
      const model = readSettings(db).claudeModel;
      const factor = /haiku/.test(model) ? 0.025 : /sonnet/.test(model) ? 0.5 : 1;
      return { pages, sentences, chars, minutes: Math.max(1, Math.round(chars / 10000 + 0.5)), usd: Math.round(chars * 0.00002 * factor * 100) / 100 };
    };
    const totalPagesOf = (docId: string): number => {
      if (!totalCache.has(docId)) {
        const raw = db.get<{ pages: string }>('SELECT pages FROM translations WHERE doc_id = ?', [docId])?.pages ?? '[]';
        totalCache.set(docId, translatable(JSON.parse(raw) as TPage[]).length);
      }
      return totalCache.get(docId)!;
    };
    const info = (docId: string): TranslationInfo => {
      const r = db.get<Omit<Row, 'pages' | 'links'>>('SELECT doc_id, status, options, glossary, out_path, error FROM translations WHERE doc_id = ?', [docId]);
      const usage = db.get<TranslationInfo['usage']>(
        `SELECT COUNT(*) AS count, COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output, COALESCE(SUM(cache_read),0) AS cacheRead,
           COALESCE(SUM(cache_write),0) AS cacheWrite, COALESCE(SUM(cost_usd),0) AS costUsd FROM usage WHERE doc_id = ? AND kind IN ('glossary','translate')`,
        [docId],
      )!;
      if (!r) return { docId, status: 'none', field: '', fieldTermCount: 0, totalPages: 0, donePages: 0, outPath: '', glossary: [], usage };
      const opts = JSON.parse(r.options || '{}') as TranslateOptions & { generated?: GlossaryEntry[] };
      const field = opts.field ?? '';
      const done = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM translation_pages WHERE doc_id = ?', [docId])!.n;
      return {
        docId,
        status: r.status,
        field,
        fieldTermCount: field ? (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM field_glossary WHERE field = ?', [field])?.n ?? 0) : 0,
        totalPages: totalPagesOf(docId),
        estimate: r.status === 'review' || r.status === 'canceled' || r.status === 'error' ? estimateOf(docId) : undefined,
        donePages: done,
        outPath: r.out_path,
        glossary: JSON.parse(r.glossary),
        error: r.error || undefined,
        usage,
        live: live.get(docId),
        extractOutdated: (opts as { extractVersion?: number }).extractVersion !== EXTRACT_VERSION,
        excludeRefs: opts.excludeRefs ?? true,
      };
    };

    const doneCount = (docId: string) => db.get<{ n: number }>('SELECT COUNT(*) AS n FROM translation_pages WHERE doc_id = ?', [docId])?.n ?? 0;
    const emit = (docId: string) => {
      const win = getWindow();
      const i = info(docId);
      win?.webContents.send(Channels.translationEvent, i);
      // 작업 표시줄 아이콘 진행률 (용어집·PDF 만들기처럼 셀 수 없는 단계는 움직이는 막대)
      if (!win) return;
      const l = i.live;
      if (!l) win.setProgressBar(-1);
      else if (l.stage === 'translate' && l.sentTotal) win.setProgressBar(Math.min(1, l.sentDone / l.sentTotal));
      else win.setProgressBar(2, { mode: 'indeterminate' });
    };
    /** 스트리밍 중에는 너무 자주 보내지 않는다 */
    const emitSoon = (docId: string) => {
      const now = Date.now();
      if (now - lastEmit < 400) return;
      lastEmit = now;
      emit(docId);
    };
    const setLive = (docId: string, patch: Partial<LiveProgress> | null) => {
      if (!patch) return void live.delete(docId);
      const cur = live.get(docId) ?? { stage: 'glossary', stageStartedAt: Date.now(), sentDone: 0, sentTotal: 0, currentPage: 0, etaMs: null };
      live.set(docId, { ...cur, ...patch });
    };

    const completer = () => {
      const s = readSettings(db);
      return { c: makeCompleter(s, loadApiKey(db)), model: s.claudeModel, provider: s.claudeProvider };
    };

    const record = (docId: string, kind: 'glossary' | 'translate', model: string, provider: 'cli' | 'api', usage: unknown) => {
      if (usage) recordUsage(db, { docId, kind, model, provider, usage: fromApiUsage(model, usage) });
    };

    // ---- 용어집 ----
    handle(Channels.translationInfo, (_e, docId: string) => info(docId));

    handle(Channels.prepareTranslation, async (_e, docId: string, pagesIn: TPage[], opts: TranslateOptions) => {
      // 같은 논문의 용어집·번역이 이미 돌고 있으면 겹쳐 시작하지 않는다
      if (preparing.has(docId) || jobs.has(docId)) return info(docId);
      let pages = pagesIn;
      // 이미 번역한 쪽이 있으면 (이어하기) 추출 결과·용어집을 그대로 쓴다
      const cur = row(docId);
      const hasProgress = !!cur && (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM translation_pages WHERE doc_id = ?', [docId])?.n ?? 0) > 0;
      if (!opts.regenerate && hasProgress && cur && JSON.parse(cur.glossary).length) {
        setRow(docId, { status: 'review', error: '' });
        emit(docId);
        return info(docId);
      }
      const prevOpts = cur ? (JSON.parse(cur.options || '{}') as TranslateOptions) : {};
      if (!pages.length && cur) pages = JSON.parse(cur.pages) as TPage[]; // 분야만 바꿔 다시 만들 때
      if (!translatable(pages).length) throw new Error('번역할 글을 찾지 못했어요. 글자가 없는 PDF(스캔본 등)일 수 있어요.');
      const field = (opts.field ?? '').trim();
      const extractVersion = pagesIn.length ? EXTRACT_VERSION : (prevOpts as { extractVersion?: number }).extractVersion;
      setRow(docId, { status: 'glossary', options: JSON.stringify({ ...prevOpts, ...opts, field, regenerate: undefined, extractVersion }), pages: JSON.stringify(pages), error: '' });
      setLive(docId, { stage: 'glossary', stageStartedAt: Date.now() });
      emit(docId);
      const sample = translatable(pages)
        .flatMap((p) => p.blocks.filter((b) => !b.skip).flatMap((b) => b.sentences.map((s) => s.text)))
        .join('\n')
        .slice(0, 15000);
      preparing.add(docId);
      try {
        const { c, model, provider } = completer();
        // 논문 정보: 제목·학술지(서지), 키워드(본문에서)
        const paper = db.get<{ title: string; journal: string }>('SELECT title, journal FROM papers WHERE doc_id = ?', [docId]);
        const kw = sample.match(/(key\s?words?|index terms|주제어)\s*[:：]?\s*([^\n]{0,300})/i)?.[2] ?? '';
        const myField = readSettings(db).myField;
        const userGloss = (f: string) =>
          f ? db.all<{ term: string; ko: string }>('SELECT term, ko FROM field_glossary WHERE field = ? ORDER BY updated_at DESC LIMIT 200', [f]) : [];
        const known = userGloss(field || myField);
        const prompt = [
          `<paper_info>\n제목: ${paper?.title ?? ''}\n학술지: ${paper?.journal ?? ''}\n키워드: ${kw}\n</paper_info>`,
          field ? `<user_field>${field}</user_field>` : myField ? `<user_main_field>${myField}</user_main_field>` : '',
          known.length ? `<user_glossary>\n${known.map((g) => `${g.term} => ${g.ko}`).join('\n')}\n</user_glossary>` : '',
          `<paper_excerpt>\n${sample}\n</paper_excerpt>`,
        ]
          .filter(Boolean)
          .join('\n');
        const r = await c.run(GLOSSARY_SYSTEM, prompt);
        record(docId, 'glossary', model, provider, r.usage);
        const parsed = extractJson<{ field?: string; terms?: GlossaryEntry[] } | GlossaryEntry[]>(r.text);
        const terms = Array.isArray(parsed) ? parsed : parsed.terms ?? [];
        const decided = (field || (!Array.isArray(parsed) && parsed.field) || myField || '').trim();
        // 이 분야에서 내가 고친 용어는 그대로 쓴다
        const mine = new Map(userGloss(decided).map((g) => [g.term.toLowerCase(), g.ko]));
        const list = terms
          .filter((g) => g && g.term && g.ko)
          .map((g) => ({ term: String(g.term).trim(), ko: mine.get(String(g.term).trim().toLowerCase()) ?? String(g.ko).trim() }));
        // 그사이 번역 기록을 지웠으면 되살리지 않는다
        const now = row(docId);
        const o = JSON.parse(now?.options || '{}');
        if (now) setRow(docId, { status: 'review', glossary: JSON.stringify(list), options: JSON.stringify({ ...o, field: decided, generated: list }) });
      } catch (err) {
        if (row(docId)) setRow(docId, { status: 'error', error: err instanceof CompleteError ? `${err.message}\n${err.detail}` : String(err) });
        notifyFailure(docId, '용어집을 만들지 못했어요', err);
      } finally {
        preparing.delete(docId);
      }
      setLive(docId, null);
      emit(docId);
      // 쪽 번역은 사용자가 용어집을 확인해야 시작하므로, 앱을 보고 있지 않으면 알려 준다
      if (row(docId)?.status === 'review' && !getWindow()?.isFocused()) notify('용어집을 확인해 주세요', `${nameOf(docId)}\n확인한 뒤 번역을 시작할 수 있어요.`);
      return info(docId);
    });

    // ---- 번역 ----
    const translatePages = async (docId: string) => {
      const r = row(docId)!;
      const pages = translatable(JSON.parse(r.pages) as TPage[]);
      const glossary = (JSON.parse(r.glossary) as GlossaryEntry[]).map((g) => `${g.term} => ${g.ko}`).join('\n');
      const fieldName = (JSON.parse(r.options || '{}') as TranslateOptions).field ?? '';
      const { c, model, provider } = completer();
      const job = { canceled: false, completer: c };
      jobs.set(docId, job);
      // 진행률은 문장 수 기준
      const sentsOf = (p: TPage) => p.blocks.filter((b) => !b.skip).reduce((n, b) => n + b.sentences.length, 0);
      const isDone = (p: TPage) => !!db.get('SELECT 1 AS x FROM translation_pages WHERE doc_id = ? AND page = ?', [docId, p.page]);
      const sentTotal = pages.reduce((n, p) => n + sentsOf(p), 0);
      let base = pages.filter(isDone).reduce((n, p) => n + sentsOf(p), 0);
      const runStart = Date.now();
      const startBase = base;
      const progress = (done: number, page: number) => {
        const madeThisRun = done - startBase;
        const elapsed = Date.now() - runStart;
        // 남은 시간: 이번에 번역한 속도로 계산 (조금 번역한 뒤부터)
        const etaMs = madeThisRun >= 3 && elapsed > 5000 ? Math.round(((sentTotal - done) * elapsed) / madeThisRun) : null;
        setLive(docId, { stage: 'translate', sentDone: done, sentTotal, currentPage: page, etaMs });
      };
      setLive(docId, { stage: 'translate', stageStartedAt: runStart, sentDone: base, sentTotal, currentPage: 0, etaMs: null });
      emit(docId);
      /** 번역문을 하나도 받지 못한 쪽: 끝난 쪽으로 저장하지 않는다 (빈 쪽이 '번역됨'으로 기록되지 않게) */
      const empty = new Set<number>();
      /** 다음에 번역할 쪽: 보고 있는 쪽부터 뒤로, 그다음 앞쪽 */
      const nextPage = () => {
        const todo = pages.filter((p) => !isDone(p) && !empty.has(p.page));
        if (!todo.length) return undefined;
        const f = focus.get(docId) ?? todo[0].page;
        return todo.find((p) => p.page >= f) ?? todo[0];
      };
      try {
        for (let p = nextPage(); p; p = nextPage()) {
          if (job.canceled) break;
          const all = p.blocks.filter((b) => !b.skip).flatMap((b) => b.sentences.map((s) => ({ id: s.id, text: s.text, ...(b.cell ? { cell: true } : {}) })));
          const result: Record<string, string> = {};
          // 새 방식으로 다시 번역할 때: 예전 번역에 같은 글이 있으면 그대로 쓰고, 없는 문장만 Claude에 보낸다
          const reuse = (JSON.parse(row(docId)!.options || '{}') as { reuse?: Record<string, string> }).reuse ?? {};
          for (const s of all) {
            const ko = reuse[sameText(s.text)];
            if (ko) result[s.id] = ko;
          }
          const sents = all.filter((s) => !result[s.id]);
          let pageDone = all.length - sents.length;
          progress(base + pageDone, p.page);
          emit(docId);
          // 쪽 안에서도 너무 길면 나눠 보낸다
          const chunks: (typeof sents)[] = [];
          let cur: typeof sents = [];
          let len = 0;
          for (const s of sents) {
            if (cur.length && (cur.length >= MAX_SENTENCES || len + s.text.length > MAX_CHARS)) {
              chunks.push(cur);
              cur = [];
              len = 0;
            }
            cur.push(s);
            len += s.text.length;
          }
          if (cur.length) chunks.push(cur);
          for (const chunk of chunks) {
            let attempt = 0;
            for (;;) {
              if (job.canceled) break;
              try {
                const res = await c.run(TRANSLATE_SYSTEM, `<field>${fieldName || '(논문 분야)'}</field>\n<glossary>\n${glossary}\n</glossary>\n<sentences>\n${JSON.stringify(chunk)}\n</sentences>`, (soFar) => {
                  // 받은 글에서 "문장ID": 개수를 센다. 마지막 하나는 아직 쓰는 중이라 뺀다
                  const n = (soFar.match(/"p\d+b\d+s\d+"\s*:/g) ?? []).length;
                  progress(base + pageDone + Math.max(0, Math.min(chunk.length, n - 1)), p.page);
                  emitSoon(docId);
                });
                record(docId, 'translate', model, provider, res.usage);
                Object.assign(result, extractJson<Record<string, string>>(res.text));
                pageDone += chunk.length;
                break;
              } catch (err) {
                if (job.canceled || ++attempt >= 2) throw err; // 한 번 더 시도
              }
            }
          }
          // 답에서 빠진 문장(짧은 표 칸이 많은 묶음에서 가끔 빠짐)은 모아서 한 번 더 요청한다.
          // 빠진 채로 두면 번역본의 그 자리에 영어 원문이 그대로 남는다.
          const missing = sents.filter((s) => !result[s.id]?.trim());
          if (missing.length && !job.canceled) {
            try {
              const res = await c.run(TRANSLATE_SYSTEM, `<field>${fieldName || '(논문 분야)'}</field>\n<glossary>\n${glossary}\n</glossary>\n<sentences>\n${JSON.stringify(missing)}\n</sentences>`);
              record(docId, 'translate', model, provider, res.usage);
              const more = extractJson<Record<string, string>>(res.text);
              for (const s of missing) if (more[s.id]?.trim()) result[s.id] = more[s.id];
            } catch (err) {
              console.warn('[translate] 빠진 문장 다시 요청 실패', err);
            }
            const still = missing.filter((s) => !result[s.id]?.trim()).length;
            if (still) console.warn(`[translate] ${p.page}쪽: ${still}개 문장은 번역을 받지 못해 원문으로 둠`);
          }
          if (job.canceled) break;
          // (문장이 한두 개뿐인 쪽은 기호 따위라 번역할 것이 없을 수 있어 넘어간다)
          if (all.length > 2 && !all.some((s) => result[s.id]?.trim())) {
            empty.add(p.page);
            console.warn(`[translate] ${p.page}쪽: 번역문을 하나도 받지 못함`);
            if (empty.size >= 3) break; // 답이 계속 비어 있으면 사용량만 들므로 그만둔다
            continue;
          }
          db.run('INSERT OR REPLACE INTO translation_pages (doc_id, page, result) VALUES (?, ?, ?)', [docId, p.page, JSON.stringify(result)]);
          base += sentsOf(p);
          progress(base, p.page);
          // 쪽이 끝날 때마다 번역본을 다시 만들어 저장한다 (바로 보이고, 껐다 켜도 남게)
          await render(docId).catch((err) => console.error('[translate] 중간 저장 실패', err));
          emit(docId);
        }
        if (job.canceled) {
          setRow(docId, { status: 'canceled' });
        } else {
          if (empty.size) throw new Error(`${[...empty].sort((a, b) => a - b).join(', ')}쪽의 번역문을 받지 못했습니다. [다시 시도]를 누르면 그 쪽부터 다시 번역합니다.`);
          const anyText = db
            .all<{ result: string }>('SELECT result FROM translation_pages WHERE doc_id = ?', [docId])
            .some((x) => Object.values(JSON.parse(x.result) as Record<string, string>).some((t) => t?.trim()));
          if (!anyText) throw new Error('번역된 내용이 없어 번역본을 만들지 않았습니다.');
          const o2 = JSON.parse(row(docId)!.options || '{}');
          if (o2.reuse) setRow(docId, { options: JSON.stringify({ ...o2, reuse: undefined }) });
          setRow(docId, { status: 'rendering' });
          setLive(docId, { stage: 'render', stageStartedAt: Date.now(), etaMs: null });
          emit(docId);
          await render(docId);
          setRow(docId, { status: 'done', error: '' });
          notify('번역 완료', `${nameOf(docId)} 번역본을 만들었습니다.`);
        }
      } catch (err) {
        setRow(docId, {
          status: job.canceled ? 'canceled' : 'error',
          error: err instanceof CompleteError ? `${err.message}\n${err.detail}` : err instanceof Error ? err.message : String(err),
        });
        if (!job.canceled) notifyFailure(docId, '번역하지 못했어요', err);
      } finally {
        jobs.delete(docId);
        setLive(docId, null);
        emit(docId);
      }
    };

    /** 저장된 번역 결과로 번역본 PDF를 만든다 (Claude 호출 없음) */
    /** 같은 논문의 번역본 만들기가 겹치지 않게 차례로 */
    const renderChain = new Map<string, Promise<unknown>>();
    const render = (docId: string): Promise<{ outPath: string; links: SentenceLink[]; bytes: Uint8Array }> => {
      const prev = renderChain.get(docId) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(() => renderNow(docId));
      renderChain.set(docId, next);
      return next;
    };
    const renderNow = async (docId: string): Promise<{ outPath: string; links: SentenceLink[]; bytes: Uint8Array }> => {
      const r = row(docId)!;
      const doc = getDocument(db, docId);
      const pages = JSON.parse(r.pages) as TPage[];
      const translated: Record<string, string> = {};
      for (const pr of db.all<{ result: string }>('SELECT result FROM translation_pages WHERE doc_id = ?', [docId])) Object.assign(translated, JSON.parse(pr.result));
      // 같은 원본·쪽 정보면 같은 작업 스레드를 다시 쓴다
      const key = `${doc.path}|${pages.length}|${r.pages.length}`;
      const { bytes, links } = await renderWorkers.render(docId, key, async () => new Uint8Array(await readFile(doc.path)), pages, translated);
      const outPath = join(dirname(doc.path), `${basename(doc.path, extname(doc.path))}(KO).pdf`);
      await writeFile(outPath, bytes);
      const o = JSON.parse(row(docId)!.options || '{}');
      setRow(docId, { out_path: outPath, links: JSON.stringify(links), options: JSON.stringify({ ...o, renderVersion: RENDER_VERSION }) });
      return { outPath, links, bytes };
    };

    handle(Channels.startTranslation, (_e, docId: string, glossary: GlossaryEntry[], field: string) => {
      if (jobs.has(docId)) return;
      const r0 = row(docId);
      // 분석하지 않은 논문은 시작할 수 없다 (예전에는 빈 번역본을 만들고 '번역됨'으로 기록했다)
      if (!r0 || !translatable(JSON.parse(r0.pages) as TPage[]).length) throw new Error('이 논문은 아직 본문을 분석하지 않았어요. [용어집 만들기]부터 해 주세요.');
      if (preparing.has(docId) || !['review', 'canceled', 'error'].includes(r0.status)) throw new Error('이 논문은 지금 번역을 시작할 수 있는 상태가 아니에요. 번역 창을 다시 열어 확인해 주세요.');
      const o = JSON.parse(r0?.options || '{}') as TranslateOptions & { generated?: GlossaryEntry[] };
      const f = (field ?? o.field ?? '').trim();
      if (f) {
        // 자동으로 만든 것과 다르게 고치거나 새로 넣은 용어 → 이 분야 내 용어집에 저장 (다음 논문에도 사용)
        const gen = new Map((o.generated ?? []).map((g) => [g.term.toLowerCase(), g.ko]));
        const now = new Date().toISOString();
        for (const g of glossary) {
          if (gen.get(g.term.toLowerCase()) === g.ko) continue;
          db.run('INSERT INTO field_glossary (field, term, ko, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(field, term) DO UPDATE SET ko = excluded.ko, updated_at = excluded.updated_at', [f, g.term, g.ko, now]);
        }
      }
      setRow(docId, { options: JSON.stringify({ ...o, field: f }) });
      setRow(docId, { status: 'translating', glossary: JSON.stringify(glossary), error: '' });
      emit(docId);
      void translatePages(docId);
    });

    handle(Channels.upgradeTranslation, async (_e, docId: string, pagesIn: TPage[]): Promise<TranslationInfo> => {
      const r = row(docId);
      if (!r || jobs.has(docId) || preparing.has(docId)) return info(docId);
      if (!translatable(pagesIn).length) throw new Error('번역할 글을 찾지 못했어요. 예전 번역은 그대로 두었습니다.');
      // 예전 번역: 원문 글 → 번역문
      const oldPages = JSON.parse(r.pages) as TPage[];
      const oldKo: Record<string, string> = {};
      for (const pr of db.all<{ result: string }>('SELECT result FROM translation_pages WHERE doc_id = ?', [docId])) Object.assign(oldKo, JSON.parse(pr.result));
      const reuse: Record<string, string> = {};
      for (const p of oldPages) for (const b of p.blocks) for (const s of b.sentences) if (oldKo[s.id]) reuse[sameText(s.text)] = oldKo[s.id];
      // 새 추출로 바꾸고, 모든 문장을 예전 번역으로 채울 수 있는 쪽은 바로 끝난 쪽으로 저장
      db.run('DELETE FROM translation_pages WHERE doc_id = ?', [docId]);
      const left: Record<string, string> = {};
      for (const p of translatable(pagesIn)) {
        const sents = p.blocks.filter((b) => !b.skip).flatMap((b) => b.sentences);
        const result: Record<string, string> = {};
        for (const s of sents) if (reuse[sameText(s.text)]) result[s.id] = reuse[sameText(s.text)];
        if (Object.keys(result).length === sents.length) db.run('INSERT INTO translation_pages (doc_id, page, result) VALUES (?, ?, ?)', [docId, p.page, JSON.stringify(result)]);
        else for (const s of sents) if (result[s.id]) left[sameText(s.text)] = result[s.id];
      }
      const o = JSON.parse(r.options || '{}');
      setRow(docId, { pages: JSON.stringify(pagesIn), options: JSON.stringify({ ...o, extractVersion: EXTRACT_VERSION, reuse: left }), status: 'review', error: '' });
      emit(docId);
      return info(docId);
    });

    handle(Channels.cancelTranslation, (_e, docId: string) => {
      const j = jobs.get(docId);
      if (!j) return;
      j.canceled = true;
      j.completer.abort();
    });

    handle(Channels.openTranslation, async (_e, docId: string): Promise<OpenedTranslation | null> => {
      const r = row(docId);
      if (!r || r.status === 'none' || r.status === 'glossary' || r.status === 'review' && !doneCount(docId)) return null;
      const pages = translatable(JSON.parse(r.pages) as TPage[]);
      const doneSet = new Set(db.all<{ page: number }>('SELECT page FROM translation_pages WHERE doc_id = ?', [docId]).map((x) => x.page));
      const pendingPages = r.status === 'done' ? [] : pages.filter((p) => !doneSet.has(p.page)).map((p) => p.page);
      const bytesOf = (buf: Buffer) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      // 번역문을 그린 블록 영역 (원문 글자가 흰 상자 밑에 남아 있어, 화면에서 선택되지 않게 가린다)
      const translatedIds = new Set<string>();
      for (const pr of db.all<{ result: string }>('SELECT result FROM translation_pages WHERE doc_id = ?', [docId])) Object.keys(JSON.parse(pr.result)).forEach((k) => translatedIds.add(k));
      const covers = (JSON.parse(r.pages) as TPage[]).flatMap((tp) => {
        const [vx0, vy0, vx1, vy1] = tp.view;
        const W = vx1 - vx0;
        const H = vy1 - vy0;
        return tp.blocks
          .filter((b) => !b.skip && b.sentences.some((s) => translatedIds.has(s.id)))
          .map((b) => ({ page: tp.page, x: (b.x0 - 1 - vx0) / W, y: (vy1 - b.y1 - 1) / H, w: (b.x1 - b.x0 + 2) / W, h: (b.y1 - b.y0 + 2) / H }));
      });
      // 아직 한 쪽도 안 끝났으면 원문을 그대로 보여 준다 (모든 쪽 '번역 대기')
      if (!doneSet.size) {
        const doc = getDocument(db, docId);
        return { data: bytesOf(await readFile(doc.path)), links: [], outPath: '', pendingPages, covers: [] };
      }
      const ver = (JSON.parse(r.options || '{}') as { renderVersion?: number }).renderVersion ?? 1;
      if (r.out_path && existsSync(r.out_path) && ver === RENDER_VERSION) {
        return { data: bytesOf(await readFile(r.out_path)), links: JSON.parse(r.links), outPath: r.out_path, pendingPages, covers };
      }
      // 번역본 파일이 지워졌거나 원본을 옮겼으면 저장된 번역으로 다시 만든다
      const made = await render(docId);
      return { data: made.bytes, links: made.links, outPath: made.outPath, pendingPages, covers };
    });

    handle(Channels.deleteTranslation, async (_e, docId: string) => {
      const r = row(docId);
      if (r?.out_path && existsSync(r.out_path)) await unlink(r.out_path).catch(() => undefined);
      db.run('DELETE FROM translation_pages WHERE doc_id = ?', [docId]);
      db.run('DELETE FROM translations WHERE doc_id = ?', [docId]);
      // 번역본 쪽 주석은 지우고, 원문 쪽은 연결만 끊는다
      db.run("DELETE FROM annotations WHERE doc_id = ? AND side = 'ko'", [docId]);
      db.run('UPDATE annotations SET link_id = NULL WHERE doc_id = ?', [docId]);
      emit(docId);
    });
  },
};

