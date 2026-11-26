// 3단계 번역 모듈: 용어집 → 쪽 단위 번역(쪽별 저장, 취소 후 이어하기) → 레이아웃 유지 번역본 PDF(원본이름(KO).pdf).
import { existsSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { Notification } from 'electron';
import type { GlossaryEntry, LiveProgress, OpenedTranslation, SentenceLink, TPage, TranslateOptions, TranslationInfo, TranslationStatus } from '../../shared/translation';
import { Channels } from '../../shared/types';
import { CompleteError, extractJson, makeCompleter, type Completer } from '../claude-complete';
import { loadApiKey, readSettings } from '../settings-store';
import { renderTranslation } from '../translate-render';
import { fromApiUsage, recordUsage } from '../usage-store';
import { getDocument } from './documents';
import type { MainModule } from './types';

const GLOSSARY_SYSTEM = `당신은 학술 논문 번역을 준비하는 용어 전문가입니다.
주어진 논문 일부를 읽고, 한국어 번역에서 일관되게 써야 할 핵심 용어집을 만듭니다.

규칙:
- 학술 용어·이 논문 고유의 개념은 "한국어(원문)" 형식으로 적습니다. 예: {"term": "self-supervised learning", "ko": "자기지도학습(self-supervised learning)"}
- 모델명·시스템명·데이터셋명·약어·고유명사처럼 번역하지 않는 편이 나은 것은 원문 그대로 둡니다. 예: {"term": "BERT", "ko": "BERT"}
- 20~50개, 중요한 것부터.
- 출력은 JSON 배열만 씁니다. 설명을 덧붙이지 않습니다.`;

const TRANSLATE_SYSTEM = `당신은 학술 논문 전문 번역가입니다. 영어(또는 외국어) 논문 문장을 자연스러운 한국어 학술 문체로 번역합니다.

입력: <sentences> 안의 JSON 배열 [{"id": "...", "text": "..."}]
출력: {"id": "번역문", ...} 형태의 JSON 객체 하나만. 입력의 모든 id를 빠짐없이 넣고, 다른 설명은 쓰지 않습니다.

번역 규칙:
- "~다" 체의 학술 문어체로 씁니다.
- <glossary>의 표기를 따릅니다. "한국어(원문)" 병기는 이 묶음에서 그 용어가 처음 나올 때만 쓰고, 이후에는 한국어만 씁니다.
- 인용 표시([12], (Smith, 2020)), 수식·변수·숫자·단위·URL은 그대로 둡니다.
- 그림·표 번호는 "그림 3", "표 2"처럼 옮깁니다.
- 문장이 줄바꿈 때문에 중간에 잘려 있어도 그 id의 글만 번역합니다 (앞뒤 문장과 합치지 않음).
- 제목·소제목·캡션은 짧고 간결하게 옮깁니다.
- 이미 한국어인 문장은 그대로 둡니다.`;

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

const translatable = (pages: TPage[]) => pages.filter((p) => p.blocks.some((b) => !b.skip && b.sentences.length));

export const translateModule: MainModule = {
  id: 'translate',
  setup({ db, handle, getWindow }) {
    const jobs = new Map<string, { canceled: boolean; completer: Completer }>();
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
      const cur = row(docId);
      const next = { status: 'none', options: '{}', pages: '[]', glossary: '[]', out_path: '', links: '[]', error: '', ...cur, ...patch };
      db.run(
        `INSERT INTO translations (doc_id, status, options, pages, glossary, out_path, links, error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_id) DO UPDATE SET status = excluded.status, options = excluded.options, pages = excluded.pages, glossary = excluded.glossary,
           out_path = excluded.out_path, links = excluded.links, error = excluded.error, updated_at = excluded.updated_at`,
        [docId, next.status, next.options, next.pages, next.glossary, next.out_path, next.links, next.error, new Date().toISOString()],
      );
    };

    const info = (docId: string): TranslationInfo => {
      const r = row(docId);
      const usage = db.get<TranslationInfo['usage']>(
        `SELECT COUNT(*) AS count, COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output, COALESCE(SUM(cache_read),0) AS cacheRead,
           COALESCE(SUM(cache_write),0) AS cacheWrite, COALESCE(SUM(cost_usd),0) AS costUsd FROM usage WHERE doc_id = ? AND kind IN ('glossary','translate')`,
        [docId],
      )!;
      if (!r) return { docId, status: 'none', totalPages: 0, donePages: 0, outPath: '', glossary: [], usage };
      const pages = JSON.parse(r.pages) as TPage[];
      const done = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM translation_pages WHERE doc_id = ?', [docId])!.n;
      return {
        docId,
        status: r.status,
        totalPages: translatable(pages).length,
        donePages: done,
        outPath: r.out_path,
        glossary: JSON.parse(r.glossary),
        error: r.error || undefined,
        usage,
        live: live.get(docId),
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

    handle(Channels.prepareTranslation, async (_e, docId: string, pages: TPage[], opts: TranslateOptions) => {
      // 이미 번역한 쪽이 있으면 (이어하기) 추출 결과·용어집을 그대로 쓴다
      const cur = row(docId);
      const hasProgress = !!cur && (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM translation_pages WHERE doc_id = ?', [docId])?.n ?? 0) > 0;
      if (hasProgress && cur && JSON.parse(cur.glossary).length) {
        setRow(docId, { status: 'review', error: '' });
        return info(docId);
      }
      setRow(docId, { status: 'glossary', options: JSON.stringify(opts), pages: JSON.stringify(pages), error: '' });
      setLive(docId, { stage: 'glossary', stageStartedAt: Date.now() });
      emit(docId);
      const sample = translatable(pages)
        .flatMap((p) => p.blocks.filter((b) => !b.skip).flatMap((b) => b.sentences.map((s) => s.text)))
        .join('\n')
        .slice(0, 15000);
      const { c, model, provider } = completer();
      try {
        const r = await c.run(GLOSSARY_SYSTEM, `<paper_excerpt>\n${sample}\n</paper_excerpt>`);
        record(docId, 'glossary', model, provider, r.usage);
        const list = extractJson<GlossaryEntry[]>(r.text)
          .filter((g) => g && g.term && g.ko)
          .map((g) => ({ term: String(g.term).trim(), ko: String(g.ko).trim() }));
        setRow(docId, { status: 'review', glossary: JSON.stringify(list) });
      } catch (err) {
        setRow(docId, { status: 'error', error: err instanceof CompleteError ? `${err.message}\n${err.detail}` : String(err) });
      }
      setLive(docId, null);
      emit(docId);
      return info(docId);
    });

    // ---- 번역 ----
    const translatePages = async (docId: string) => {
      const r = row(docId)!;
      const pages = translatable(JSON.parse(r.pages) as TPage[]);
      const glossary = (JSON.parse(r.glossary) as GlossaryEntry[]).map((g) => `${g.term} => ${g.ko}`).join('\n');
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
      /** 다음에 번역할 쪽: 보고 있는 쪽부터 뒤로, 그다음 앞쪽 */
      const nextPage = () => {
        const todo = pages.filter((p) => !isDone(p));
        if (!todo.length) return undefined;
        const f = focus.get(docId) ?? todo[0].page;
        return todo.find((p) => p.page >= f) ?? todo[0];
      };
      try {
        for (let p = nextPage(); p; p = nextPage()) {
          if (job.canceled) break;
          const sents = p.blocks.filter((b) => !b.skip).flatMap((b) => b.sentences.map((s) => ({ id: s.id, text: s.text })));
          let pageDone = 0;
          progress(base, p.page);
          emit(docId);
          const result: Record<string, string> = {};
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
                const res = await c.run(TRANSLATE_SYSTEM, `<glossary>\n${glossary}\n</glossary>\n<sentences>\n${JSON.stringify(chunk)}\n</sentences>`, (soFar) => {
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
          if (job.canceled) break;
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
          setRow(docId, { status: 'rendering' });
          setLive(docId, { stage: 'render', stageStartedAt: Date.now(), etaMs: null });
          emit(docId);
          await render(docId);
          setRow(docId, { status: 'done', error: '' });
          if (Notification.isSupported()) {
            const doc = getDocument(db, docId);
            new Notification({ title: '번역 완료', body: `${doc.fileName} 번역본을 만들었습니다.` }).show();
          }
        }
      } catch (err) {
        setRow(docId, {
          status: job.canceled ? 'canceled' : 'error',
          error: err instanceof CompleteError ? `${err.message}\n${err.detail}` : err instanceof Error ? err.message : String(err),
        });
      } finally {
        jobs.delete(docId);
        setLive(docId, null);
        emit(docId);
      }
    };

    /** 저장된 번역 결과로 번역본 PDF를 만든다 (Claude 호출 없음) */
    const render = async (docId: string): Promise<{ outPath: string; links: SentenceLink[]; bytes: Uint8Array }> => {
      const r = row(docId)!;
      const doc = getDocument(db, docId);
      const pages = JSON.parse(r.pages) as TPage[];
      const translated: Record<string, string> = {};
      for (const pr of db.all<{ result: string }>('SELECT result FROM translation_pages WHERE doc_id = ?', [docId])) Object.assign(translated, JSON.parse(pr.result));
      const original = await readFile(doc.path);
      const { bytes, links } = await renderTranslation(original, pages, translated);
      const outPath = join(dirname(doc.path), `${basename(doc.path, extname(doc.path))}(KO).pdf`);
      await writeFile(outPath, bytes);
      setRow(docId, { out_path: outPath, links: JSON.stringify(links) });
      return { outPath, links, bytes };
    };

    handle(Channels.startTranslation, (_e, docId: string, glossary: GlossaryEntry[]) => {
      if (jobs.has(docId)) return;
      setRow(docId, { status: 'translating', glossary: JSON.stringify(glossary), error: '' });
      emit(docId);
      void translatePages(docId);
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
      // 아직 한 쪽도 안 끝났으면 원문을 그대로 보여 준다 (모든 쪽 '번역 대기')
      if (!doneSet.size) {
        const doc = getDocument(db, docId);
        return { data: bytesOf(await readFile(doc.path)), links: [], outPath: '', pendingPages };
      }
      if (r.out_path && existsSync(r.out_path)) {
        return { data: bytesOf(await readFile(r.out_path)), links: JSON.parse(r.links), outPath: r.out_path, pendingPages };
      }
      // 번역본 파일이 지워졌거나 원본을 옮겼으면 저장된 번역으로 다시 만든다
      const made = await render(docId);
      return { data: made.bytes, links: made.links, outPath: made.outPath, pendingPages };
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

