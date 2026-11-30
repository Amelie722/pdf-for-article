// 3단계 번역 모듈: 용어집 → 쪽 단위 번역(쪽별 저장, 취소 후 이어하기) → 레이아웃 유지 번역본 PDF(원본이름(KO).pdf).
import { powerMonitor, powerSaveBlocker } from 'electron';
import { existsSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { EXTRACT_VERSION, holdText } from '../../shared/translation';
import type { GlossaryEntry, LiveProgress, OpenedTranslation, SentenceLink, TPage, TranslateOptions, TranslationFailure, TranslationInfo, TranslationJobOptions, TranslationJobs, TranslationStage, TranslationStatus } from '../../shared/translation';
import { Channels, type AnalyzeReport } from '../../shared/types';
import { CompleteError, extractJson, makeCompleter, type CompleteResult } from '../claude-complete';
import { notify } from '../notify';
import { PageAnalysis } from '../page-analysis';
import { setBusyCheck } from '../quit-guard';
import { loadApiKey, readSettings } from '../settings-store';
import { Worker } from 'node:worker_threads';
import { renderTranslation } from '../translate-render';
import { holdKindOf, TranslationQueue, type JobControl } from '../translation-queue';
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
/** 답이 이만큼 전혀 오지 않으면 끊긴 것으로 본다 (절전에서 깨어난 뒤 영영 기다리지 않게) */
const STALL_MS = 8 * 60_000;
const NO_TEXT = '번역할 글을 찾지 못했어요. 글자가 없는 PDF(스캔본 등)일 수 있어요.';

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
    /** 용어집만 다시 만드는 중인 논문 (번역 줄과 따로, 사용자가 용어집을 보고 있을 때) */
    const preparing = new Set<string>();
    const analysis = new PageAnalysis(getWindow);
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
      return { pages, sentences, ...costOf(chars) };
    };
    const costOf = (chars: number) => {
      const model = readSettings(db).claudeModel;
      const factor = /haiku/.test(model) ? 0.025 : /sonnet/.test(model) ? 0.5 : 1;
      return { chars, minutes: Math.max(1, Math.round(chars / 10000 + 0.5)), usd: Math.round(chars * 0.00002 * factor * 100) / 100 };
    };
    /** 아직 분석하지 않은 논문: 전에 분석한 논문들의 쪽당 글자 수로 어림한다 */
    const charsPerPage = () => {
      const docs = db.all<{ doc_id: string }>("SELECT doc_id FROM translations WHERE pages <> '[]' ORDER BY updated_at DESC LIMIT 5");
      const sizes = docs.flatMap((d) => [...sizesOf(d.doc_id).values()]);
      return sizes.length ? sizes.reduce((n, v) => n + v.chars, 0) / sizes.length : 3000;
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
      if (!r) return { docId, status: 'none', field: '', fieldTermCount: 0, totalPages: 0, donePages: 0, outPath: '', glossary: [], usage, live: live.get(docId), job: jobOf(docId) };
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
        job: jobOf(docId),
        extractOutdated: (opts as { extractVersion?: number }).extractVersion !== EXTRACT_VERSION,
        excludeRefs: opts.excludeRefs ?? true,
      };
    };

    const doneCount = (docId: string) => db.get<{ n: number }>('SELECT COUNT(*) AS n FROM translation_pages WHERE doc_id = ?', [docId])?.n ?? 0;
    const jobOf = (docId: string): TranslationInfo['job'] => {
      const at = queue.order().indexOf(docId);
      return at < 0 ? undefined : { running: queue.currentId === docId, ahead: at, hold: queue.hold };
    };
    /** 번역 작업 목록에 보일 내용 */
    const jobsView = (): TranslationJobs => ({
      hold: queue.hold,
      jobs: queue.order().map((docId) => {
        const running = queue.currentId === docId;
        const l = running ? live.get(docId) : undefined;
        const title = db.get<{ t: string }>("SELECT COALESCE(NULLIF(p.title, ''), d.file_name) AS t FROM documents d LEFT JOIN papers p ON p.doc_id = d.id WHERE d.id = ?", [docId])?.t ?? '논문';
        const done = doneCount(docId);
        const ratio = l?.sentTotal ? Math.min(1, l.sentDone / l.sentTotal) : 0;
        const percent = l?.stage === 'translate' ? Math.round(ratio * 100) : null;
        let text = done ? `차례를 기다리는 중 · ${done}쪽은 번역함` : '차례를 기다리는 중';
        if (running) {
          if (l?.stage === 'extract') text = `본문 분석 ${l.sentDone}/${l.sentTotal || '…'}쪽`;
          else if (l?.stage === 'glossary') text = '용어집 만드는 중';
          else if (l?.stage === 'render') text = '번역본 PDF 만드는 중';
          else if (l?.stage === 'translate') text = `문장 ${l.sentDone}/${l.sentTotal}${l.etaMs != null ? ` · 약 ${Math.max(1, Math.round(l.etaMs / 60000))}분 남음` : ''}`;
          else text = '시작하는 중';
        } else if (queue.hold) text = text.replace('차례를', '다시 시도할 때를');
        return { docId, title, running, text, percent };
      }),
    });
    /** 번역하는 동안 컴퓨터가 저절로 절전에 들어가지 않게 (화면은 꺼질 수 있다) */
    let awake: number | null = null;
    const showJobs = () => {
      const working = !!queue.currentId && !process.env.PAPER_READER_DATA_DIR;
      if (working && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension');
      else if (!working && awake !== null) {
        powerSaveBlocker.stop(awake);
        awake = null;
      }
      const win = getWindow();
      if (!win || win.isDestroyed()) return;
      win.webContents.send(Channels.translationJobsEvent, jobsView());
      // 작업 표시줄 아이콘 진행률: 지금 하고 있는 논문 하나만 (셀 수 없는 단계는 움직이는 막대)
      const l = queue.currentId ? live.get(queue.currentId) : undefined;
      if (queue.hold && queue.order().length) win.setProgressBar(0.5, { mode: 'paused' });
      else if (!queue.currentId) win.setProgressBar(-1);
      else if (l?.stage === 'translate' && l.sentTotal) win.setProgressBar(Math.min(1, l.sentDone / l.sentTotal));
      else win.setProgressBar(2, { mode: 'indeterminate' });
    };
    const emit = (docId: string) => {
      const win = getWindow();
      if (win && !win.isDestroyed()) win.webContents.send(Channels.translationEvent, info(docId));
      showJobs();
    };
    /** 스트리밍 중에는 너무 자주 보내지 않는다 */
    const emitSoon = (docId: string) => {
      const now = Date.now();
      if (now - lastEmit < 400) return;
      lastEmit = now;
      emit(docId);
    };
    /** 마지막으로 하던 단계 (실패했을 때 무엇을 하다 그랬는지) */
    const lastStage = new Map<string, TranslationStage>();
    const setLive = (docId: string, patch: Partial<LiveProgress> | null) => {
      if (!patch) return void live.delete(docId);
      if (patch.stage) lastStage.set(docId, patch.stage);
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

    const detailOf = (err: unknown) => (err instanceof CompleteError ? `${err.message}\n${err.detail}` : '');
    /** Claude에게 묻는다. 답이 오랫동안 전혀 오지 않으면 끊고, 네트워크 문제로 보아 나중에 다시 한다 */
    const ask = async (ctl: JobControl, system: string, prompt: string, onText?: (soFar: string) => void): Promise<CompleteResult> => {
      const c = ctl.completer!;
      let timer: NodeJS.Timeout | undefined;
      let giveUp: (err: Error) => void = () => undefined;
      const stalled = new Promise<never>((_ok, fail) => (giveUp = fail));
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          giveUp(new CompleteError('Claude의 답이 오지 않아요.', '응답이 끊김'));
          c.abort();
        }, STALL_MS);
      };
      arm();
      try {
        return await Promise.race([
          c.run(system, prompt, (soFar) => {
            arm();
            onText?.(soFar);
          }),
          stalled,
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    // ---- 용어집 ----
    handle(Channels.translationInfo, (_e, docId: string) => info(docId));

    /** 용어집을 만들었는지 (고른 용어가 하나도 없을 수도 있으므로 만든 기록도 본다) */
    const glossaryReady = (r: Row) => JSON.parse(r.glossary).length > 0 || !!(JSON.parse(r.options || '{}') as { generated?: unknown }).generated;

    /** 용어집을 만들어 저장한다 (상태는 부른 쪽이 정한다). 실패하면 오류를 던진다 */
    const makeGlossary = async (docId: string, ctl: JobControl, field: string) => {
      const pages = JSON.parse(row(docId)!.pages) as TPage[];
      setRow(docId, { status: 'glossary', error: '' });
      setLive(docId, { stage: 'glossary', stageStartedAt: Date.now() });
      emit(docId);
      const sample = translatable(pages)
        .flatMap((p) => p.blocks.filter((b) => !b.skip).flatMap((b) => b.sentences.map((s) => s.text)))
        .join('\n')
        .slice(0, 15000);
      const { c, model, provider } = completer();
      ctl.completer = c;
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
      const r = await ask(ctl, GLOSSARY_SYSTEM, prompt);
      record(docId, 'glossary', model, provider, r.usage);
      const parsed = extractJson<{ field?: string; terms?: GlossaryEntry[] } | GlossaryEntry[]>(r.text);
      const terms = Array.isArray(parsed) ? parsed : parsed.terms ?? [];
      const decided = (field || (!Array.isArray(parsed) && parsed.field) || myField || '').trim();
      // 이 분야에서 내가 고친 용어는 그대로 쓴다
      const mine = new Map(userGloss(decided).map((g) => [g.term.toLowerCase(), g.ko]));
      const list = terms
        .filter((g) => g && g.term && g.ko)
        .map((g) => ({ term: String(g.term).trim(), ko: mine.get(String(g.term).trim().toLowerCase()) ?? String(g.ko).trim() }));
      // 그사이 멈췄거나 번역 기록을 지웠으면 되살리지 않는다
      const now = row(docId);
      if (!now || ctl.canceled) return;
      setRow(docId, { glossary: JSON.stringify(list), options: JSON.stringify({ ...JSON.parse(now.options || '{}'), field: decided, generated: list }) });
    };

    // 분야를 바꿔 용어집만 다시 만든다 (사용자가 보고 있으므로 번역 줄을 기다리지 않고 바로)
    handle(Channels.regenerateGlossary, async (_e, docId: string, field: string) => {
      if (preparing.has(docId) || queue.has(docId) || row(docId)?.status !== 'review') return info(docId);
      preparing.add(docId);
      try {
        await makeGlossary(docId, { canceled: false, completer: null, progressed: () => undefined }, field.trim());
      } finally {
        // 실패해도 전에 만든 용어집으로 시작할 수 있게 확인하는 상태로 돌려놓는다
        preparing.delete(docId);
        if (row(docId)) setRow(docId, { status: 'review' });
        setLive(docId, null);
        emit(docId);
      }
      return info(docId);
    });

    // ---- 번역 ----
    const translatePages = async (docId: string, ctl: JobControl) => {
      setRow(docId, { status: 'translating', error: '' });
      const r = row(docId)!;
      const pages = translatable(JSON.parse(r.pages) as TPage[]);
      const glossary = (JSON.parse(r.glossary) as GlossaryEntry[]).map((g) => `${g.term} => ${g.ko}`).join('\n');
      const fieldName = (JSON.parse(r.options || '{}') as TranslateOptions).field ?? '';
      const { c, model, provider } = completer();
      ctl.completer = c;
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
      {
        for (let p = nextPage(); p; p = nextPage()) {
          if (ctl.canceled) return;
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
              if (ctl.canceled) return;
              try {
                const res = await ask(ctl, TRANSLATE_SYSTEM, `<field>${fieldName || '(논문 분야)'}</field>\n<glossary>\n${glossary}\n</glossary>\n<sentences>\n${JSON.stringify(chunk)}\n</sentences>`, (soFar) => {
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
                // 한 번 더 시도. 한도·네트워크 문제는 바로 다시 해도 안 되므로 번역 줄에 맡긴다 (기다렸다가 이 쪽부터 다시)
                if (ctl.canceled || holdKindOf(detailOf(err)) || ++attempt >= 2) throw err;
              }
            }
          }
          // 답에서 빠진 문장(짧은 표 칸이 많은 묶음에서 가끔 빠짐)은 모아서 한 번 더 요청한다.
          // 빠진 채로 두면 번역본의 그 자리에 영어 원문이 그대로 남는다.
          const missing = sents.filter((s) => !result[s.id]?.trim());
          if (missing.length && !ctl.canceled) {
            try {
              const res = await ask(ctl, TRANSLATE_SYSTEM, `<field>${fieldName || '(논문 분야)'}</field>\n<glossary>\n${glossary}\n</glossary>\n<sentences>\n${JSON.stringify(missing)}\n</sentences>`);
              record(docId, 'translate', model, provider, res.usage);
              const more = extractJson<Record<string, string>>(res.text);
              for (const s of missing) if (more[s.id]?.trim()) result[s.id] = more[s.id];
            } catch (err) {
              // 한도·네트워크 문제면 이 쪽을 끝난 것으로 저장하지 않는다 (빠진 문장이 영어로 굳지 않게)
              if (holdKindOf(detailOf(err))) throw err;
              console.warn('[translate] 빠진 문장 다시 요청 실패', err);
            }
            const still = missing.filter((s) => !result[s.id]?.trim()).length;
            if (still) console.warn(`[translate] ${p.page}쪽: ${still}개 문장은 번역을 받지 못해 원문으로 둠`);
          }
          if (ctl.canceled) return;
          // (문장이 한두 개뿐인 쪽은 기호 따위라 번역할 것이 없을 수 있어 넘어간다)
          if (all.length > 2 && !all.some((s) => result[s.id]?.trim())) {
            empty.add(p.page);
            console.warn(`[translate] ${p.page}쪽: 번역문을 하나도 받지 못함`);
            if (empty.size >= 3) break; // 답이 계속 비어 있으면 사용량만 들므로 그만둔다
            continue;
          }
          db.run('INSERT OR REPLACE INTO translation_pages (doc_id, page, result) VALUES (?, ?, ?)', [docId, p.page, JSON.stringify(result)]);
          ctl.progressed();
          base += sentsOf(p);
          progress(base, p.page);
          // 쪽이 끝날 때마다 번역본을 다시 만들어 저장한다 (바로 보이고, 껐다 켜도 남게)
          await render(docId).catch((err) => console.error('[translate] 중간 저장 실패', err));
          emit(docId);
        }
        if (ctl.canceled) return;
        {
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
      }
    };

    /** 한 논문을 끝까지: 본문 분석 → 용어집 → (용어집을 먼저 보기로 했으면 여기까지) → 쪽 번역 → 번역본. 이미 한 단계는 건너뛴다 */
    const runJob = async (docId: string, opts: TranslationJobOptions, ctl: JobControl) => {
      const analyze = async (excludeRefs: boolean) => {
        setLive(docId, { stage: 'extract', stageStartedAt: Date.now(), sentDone: 0, sentTotal: 0, currentPage: 0, etaMs: null });
        emit(docId);
        ctl.completer = { run: () => Promise.reject(new Error('분석 중')), abort: () => analysis.cancel() };
        const pages = await analysis.run(docId, excludeRefs, (page, total) => {
          setLive(docId, { sentDone: page, sentTotal: total });
          emitSoon(docId);
        });
        if (!translatable(pages).length) throw new Error(NO_TEXT);
        return pages;
      };
      try {
        const optsOf = (r: Row | undefined) => JSON.parse(r?.options || '{}') as TranslateOptions & { extractVersion?: number };
        let r = row(docId);
        const excludeRefs = opts.excludeRefs ?? optsOf(r).excludeRefs ?? true;
        if (opts.upgrade && r) {
          const pages = await analyze(excludeRefs);
          if (ctl.canceled) return;
          applyUpgrade(docId, pages);
          // 앱이 꺼졌다 켜져도 분석을 되풀이하지 않게
          queue.update(docId, { ...opts, upgrade: false });
        } else if (!r || !translatable(JSON.parse(r.pages) as TPage[]).length || (!doneCount(docId) && (optsOf(r).extractVersion !== EXTRACT_VERSION || (optsOf(r).excludeRefs ?? true) !== excludeRefs))) {
          // 처음이거나, 번역한 쪽이 없는데 분석 방식·선택이 달라졌으면 새로 분석한다
          const pages = await analyze(excludeRefs);
          if (ctl.canceled) return;
          setRow(docId, { status: 'none', options: JSON.stringify({ ...optsOf(r), excludeRefs, extractVersion: EXTRACT_VERSION }), pages: JSON.stringify(pages), error: '' });
        }
        r = row(docId)!;
        if (!glossaryReady(r)) {
          await makeGlossary(docId, ctl, optsOf(r).field ?? '');
          if (ctl.canceled) return;
        }
        if (opts.reviewFirst && !opts.approved && !doneCount(docId)) {
          setRow(docId, { status: 'review' });
          if (!getWindow()?.isFocused()) notify('용어집을 확인해 주세요', `${nameOf(docId)}\n확인한 뒤 번역을 시작할 수 있어요.`);
          return;
        }
        await translatePages(docId, ctl);
      } finally {
        setLive(docId, null);
      }
    };

    const queue: TranslationQueue = new TranslationQueue(db, {
      run: runJob,
      detailOf,
      rest: (docId) => {
        const r = row(docId);
        if (r && ['glossary', 'translating', 'rendering'].includes(r.status)) setRow(docId, { status: doneCount(docId) || glossaryReady(r) ? 'canceled' : 'none' });
      },
      failed: (docId, err) => {
        const preparingStage = (lastStage.get(docId) ?? 'extract') === 'extract';
        const title = preparingStage ? '번역 준비를 하지 못했어요' : '번역하지 못했어요';
        console.error(`[translate] ${title}`, docId, err);
        // 분석하다 실패한 것은 번역 기록(새 방식으로 다시 하던 번역본 포함)을 건드리지 않는다
        if (row(docId) && !preparingStage) setRow(docId, { status: 'error', error: detailOf(err) || (err instanceof Error ? err.message : String(err)) });
        notifyFailure(docId, title, err);
        const f: TranslationFailure = { docId, fileName: nameOf(docId), title, why: (err instanceof Error ? err.message : String(err)).split('\n')[0] };
        getWindow()?.webContents.send(Channels.translationFailureEvent, f);
      },
      held: (hold) => {
        // 같은 이유로 되풀이해 기다릴 때마다 알리지는 않는다
        if (hold.kind !== lastHeld) notify('번역이 기다리고 있어요', holdText(hold).slice(0, 250));
        lastHeld = hold.kind;
      },
      changed: (docIds) => {
        if (!queue.hold && queue.currentId && live.get(queue.currentId)?.stage === 'translate') lastHeld = '';
        if (!docIds.length) showJobs();
        docIds.forEach(emit);
      },
    });
    let lastHeld = '';
    setBusyCheck(() => !!queue.currentId || (queue.order().length > 0 && queue.hold?.kind !== 'action'));
    // 절전에서 깨어나면 인터넷이 다시 이어질 시간을 주고, 네트워크 때문에 기다리던 것을 바로 다시 한다
    powerMonitor.on('resume', () => setTimeout(() => queue.retryNow('network'), 10_000));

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

    handle(Channels.queueTranslation, (_e, docIds: string[], options: TranslationJobOptions) => {
      const opts: TranslationJobOptions = { excludeRefs: options.excludeRefs, reviewFirst: !!options.reviewFirst, upgrade: !!options.upgrade };
      for (const docId of docIds) {
        getDocument(db, docId);
        if (preparing.has(docId)) throw new Error('용어집을 다시 만드는 중이에요. 끝난 뒤에 눌러 주세요.');
        if (row(docId)?.status === 'done' && doneCount(docId) && !opts.upgrade) continue; // 이미 번역본이 있음
        queue.add(docId, opts);
      }
    });
    handle(Channels.translationEstimate, (_e, docId: string, pageCount: number) => {
      const r = row(docId);
      if (r && translatable(JSON.parse(r.pages) as TPage[]).length) return { ...estimateOf(docId), rough: false };
      const pages = pageCount || (db.get<{ n: number }>('SELECT page_count AS n FROM documents WHERE id = ?', [docId])?.n ?? 0);
      return { pages, sentences: 0, ...costOf(Math.round(pages * charsPerPage())), rough: true };
    });
    handle(Channels.translationJobs, () => jobsView());
    handle(Channels.moveTranslation, (_e, docId: string, by: number) => queue.move(docId, by < 0 ? -1 : 1));
    handle(Channels.retryTranslations, () => queue.retryNow());
    handle(Channels.reportAnalysis, (_e, report: AnalyzeReport) => analysis.report(report));
    handle(Channels.translationReady, () => {
      analysis.onReady();
      return queue.start();
    });

    /** 사용자가 용어집을 확인함 → 번역 줄에 세운다 */
    handle(Channels.startTranslation, (_e, docId: string, glossary: GlossaryEntry[], field: string) => {
      const r0 = row(docId);
      // 분석하지 않은 논문은 시작할 수 없다 (예전에는 빈 번역본을 만들고 '번역됨'으로 기록했다)
      if (!r0 || !translatable(JSON.parse(r0.pages) as TPage[]).length) throw new Error('이 논문은 아직 본문을 분석하지 않았어요. [번역 시작]부터 해 주세요.');
      if (preparing.has(docId) || queue.has(docId) || r0.status !== 'review') throw new Error('이 논문은 지금 번역을 시작할 수 있는 상태가 아니에요. 번역 창을 다시 열어 확인해 주세요.');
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
      // 용어를 모두 지웠어도 확인한 것이므로 다시 만들지 않게 만든 기록을 남긴다
      setRow(docId, { options: JSON.stringify({ ...o, field: f, generated: o.generated ?? [] }), glossary: JSON.stringify(glossary), error: '' });
      queue.add(docId, { approved: true });
    });

    /** 새로 분석한 쪽으로 바꾸고, 글이 같은 문장은 예전 번역을 다시 쓴다 */
    const applyUpgrade = (docId: string, pagesIn: TPage[]) => {
      const r = row(docId)!;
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
      setRow(docId, { pages: JSON.stringify(pagesIn), options: JSON.stringify({ ...o, extractVersion: EXTRACT_VERSION, reuse: left }), status: 'canceled', error: '' });
    };

    // 하고 있으면 멈추고, 기다리고 있으면 줄에서 뺀다
    handle(Channels.cancelTranslation, (_e, docId: string) => queue.remove(docId));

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
      await queue.remove(docId); // 번역하고 있으면 정말 멈춘 뒤에 지운다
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

