// 3단계 번역 모듈: 용어집 → 쪽 단위 번역(쪽별 저장, 취소 후 이어하기) → 레이아웃 유지 번역본 PDF(원본이름(KO).pdf).
import { existsSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { GlossaryEntry, OpenedTranslation, SentenceLink, TPage, TranslateOptions, TranslationInfo, TranslationStatus } from '../../shared/translation';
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
      };
    };

    const emit = (docId: string) => getWindow()?.webContents.send(Channels.translationEvent, info(docId));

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
      try {
        for (const p of pages) {
          if (job.canceled) break;
          if (db.get('SELECT 1 AS x FROM translation_pages WHERE doc_id = ? AND page = ?', [docId, p.page])) continue;
          const sents = p.blocks.filter((b) => !b.skip).flatMap((b) => b.sentences.map((s) => ({ id: s.id, text: s.text })));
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
                const res = await c.run(TRANSLATE_SYSTEM, `<glossary>\n${glossary}\n</glossary>\n<sentences>\n${JSON.stringify(chunk)}\n</sentences>`);
                record(docId, 'translate', model, provider, res.usage);
                Object.assign(result, extractJson<Record<string, string>>(res.text));
                break;
              } catch (err) {
                if (job.canceled || ++attempt >= 2) throw err; // 한 번 더 시도
              }
            }
          }
          if (job.canceled) break;
          db.run('INSERT OR REPLACE INTO translation_pages (doc_id, page, result) VALUES (?, ?, ?)', [docId, p.page, JSON.stringify(result)]);
          emit(docId);
        }
        if (job.canceled) {
          setRow(docId, { status: 'canceled' });
        } else {
          setRow(docId, { status: 'rendering' });
          emit(docId);
          await render(docId);
          setRow(docId, { status: 'done', error: '' });
        }
      } catch (err) {
        setRow(docId, {
          status: job.canceled ? 'canceled' : 'error',
          error: err instanceof CompleteError ? `${err.message}\n${err.detail}` : err instanceof Error ? err.message : String(err),
        });
      } finally {
        jobs.delete(docId);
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
      if (!r || r.status !== 'done') return null;
      if (r.out_path && existsSync(r.out_path)) {
        const buf = await readFile(r.out_path);
        return { data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), links: JSON.parse(r.links), outPath: r.out_path };
      }
      // 번역본 파일이 지워졌거나 원본을 옮겼으면 저장된 번역으로 다시 만든다
      const made = await render(docId);
      return { data: made.bytes, links: made.links, outPath: made.outPath };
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

