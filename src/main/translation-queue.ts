// 번역 줄 세우기: 번역을 맡긴 논문을 한 번에 한 편씩, 끝날 때까지 진행한다 (화면에서 무엇을 보든 상관없이).
// - 맡긴 일은 DB(translation_jobs)에 적어 두어, 앱을 껐다 켜도 남은 것부터 이어서 한다. 사용자가 멈추거나 뺀 것은 지운다.
// - 동시에 돌리지 않는다: 구독 한도를 함께 써서 모두 실패할 수 있다.
// - 한도·네트워크처럼 기다리면 풀리는 오류는 실패로 치지 않고, 줄 전체를 잠시 멈췄다가 저절로 다시 한다 (다음 논문도 같은 이유로 실패하므로).
//   로그인처럼 사용자가 할 일이 있는 오류는 [지금 다시 시도]를 누를 때까지 기다린다. 그 논문만의 오류는 그 논문만 실패로 끝내고 다음으로 간다.
import type { TranslationHold, TranslationJobOptions } from '../shared/translation';
import type { Completer } from './claude-complete';
import type { Db } from './db';
import { activeTranslation } from './translation-state';

const MIN = 60_000;
/** 시험에서는 기다리는 시간을 줄인다 */
const testWait = Number(process.env.PAPER_READER_DATA_DIR && process.env.PAPER_READER_RETRY_MS) || 0;
/** 몇 번째로 잇달아 막혔는지에 따라 기다리는 시간. 끝까지 다 쓰면 사용자가 누를 때까지 기다린다. 한 쪽이라도 번역되면 처음부터 센다 */
const WAITS: Record<'limit' | 'network', { first: number[]; then: number; max: number }> = {
  // 한도는 보통 몇 시간 안에 풀린다: 30분마다 하루 동안
  limit: { first: [], then: 30 * MIN, max: 48 },
  network: { first: [MIN, 3 * MIN, 10 * MIN], then: 30 * MIN, max: 20 },
};

/** 기다리거나 사용자가 처리하면 풀리는 오류의 종류. 그 논문만의 오류면 null */
export function holdKindOf(detail: string): TranslationHold['kind'] | null {
  if (/failed to authenticate|not logged in|oauth (session|token)|please run \/login|authentication_error|invalid api key|API 키를 먼저|Claude Code를 찾지 못/i.test(detail)) return 'action';
  if (/does not support this model|or newer is required|claude update|model.*(not found|not available|not supported|invalid)|unknown model|credit balance/i.test(detail)) return 'action';
  if (/usage limit|limit reached|rate.?limit|quota|too many requests|5-hour|weekly limit|\b429\b/i.test(detail)) return 'limit';
  if (/overloaded|server error|\b(500|502|503|504|529)\b|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network|connection|응답이 끊김/i.test(detail)) return 'network';
  return null;
}

/** 하고 있는 일의 손잡이: 멈추기, 진행이 있었음을 알리기 */
export interface JobControl {
  canceled: boolean;
  completer: Completer | null;
  /** 한 쪽이라도 번역됨 → 잇달아 막힌 횟수를 처음부터 센다 */
  progressed(): void;
}

export interface QueueSteps {
  /** 그 논문을 끝까지 (또는 사용자가 용어집을 확인할 차례까지) 진행한다. 실패하면 오류를 던진다 */
  run(docId: string, options: TranslationJobOptions, ctl: JobControl): Promise<void>;
  /** 멈췄거나 기다리게 됨: '번역 중' 같은 기록을 이어서 할 수 있는 상태로 바꾼다 */
  rest(docId: string): void;
  failed(docId: string, err: unknown): void;
  held(hold: TranslationHold): void;
  /** 줄이나 하고 있는 일이 바뀜 */
  changed(docIds: string[]): void;
  /** 오류의 자세한 내용 (종류를 가리려고) */
  detailOf(err: unknown): string;
}

interface JobRow {
  doc_id: string;
  sort: number;
  options: string;
}

export class TranslationQueue {
  private current: { docId: string; ctl: JobControl; finished: Promise<void> } | null = null;
  private hold_: TranslationHold | null = null;
  private timer: NodeJS.Timeout | null = null;
  private blocked = 0;
  private started = false;
  private looping = false;

  constructor(private readonly db: Db, private readonly steps: QueueSteps) {}

  private rows(): JobRow[] {
    return this.db.all<JobRow>('SELECT j.doc_id, j.sort, j.options FROM translation_jobs j JOIN documents d ON d.id = j.doc_id WHERE d.deleted_at IS NULL ORDER BY j.sort');
  }
  private ids(): string[] {
    return this.rows().map((r) => r.doc_id);
  }

  get hold(): TranslationHold | null {
    return this.hold_;
  }
  get currentId(): string | null {
    return this.current && !this.current.ctl.canceled ? this.current.docId : null;
  }
  has(docId: string): boolean {
    return !!this.db.get('SELECT 1 AS x FROM translation_jobs WHERE doc_id = ?', [docId]);
  }
  /** 하고 있는 것이 맨 앞, 나머지는 할 차례대로 */
  order(): string[] {
    const cur = this.currentId;
    const rest = this.ids().filter((id) => id !== cur);
    return cur ? [cur, ...rest] : rest;
  }

  /** 앱을 켜고 준비가 되면 한 번. 지난번에 남은 일의 수를 돌려준다 */
  start(): number {
    if (this.started) return 0;
    this.started = true;
    const n = this.rows().length;
    void this.loop();
    return n;
  }

  /** 줄 맨 뒤에 세운다. 이미 기다리고 있으면 자리는 그대로 두고 선택만 바꾼다 */
  add(docId: string, options: TranslationJobOptions): void {
    if (this.currentId === docId) return;
    const last = this.db.get<{ n: number }>('SELECT COALESCE(MAX(sort), 0) AS n FROM translation_jobs')?.n ?? 0;
    this.db.run(
      `INSERT INTO translation_jobs (doc_id, sort, options, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(doc_id) DO UPDATE SET options = excluded.options`,
      [docId, last + 1, JSON.stringify(options), new Date().toISOString()],
    );
    // 로그인 같은 일을 처리하고 다시 눌렀을 것이므로 바로 해 본다
    if (this.hold_?.kind === 'action') this.clearHold();
    this.steps.changed(this.ids());
    void this.loop();
  }

  /** 하는 중에 남은 선택을 바꾼다 (다시 켰을 때 이미 한 단계를 되풀이하지 않게) */
  update(docId: string, options: TranslationJobOptions): void {
    this.db.run('UPDATE translation_jobs SET options = ? WHERE doc_id = ?', [JSON.stringify(options), docId]);
  }

  /** 멈추거나 줄에서 뺀다. 하고 있던 일이면 정말 끝날 때까지 기다린다 */
  async remove(docId: string): Promise<void> {
    const before = this.ids();
    // 먼저 지워야 끝난 뒤에 다시 집지 않는다
    this.db.run('DELETE FROM translation_jobs WHERE doc_id = ?', [docId]);
    const cur = this.current;
    if (cur?.docId === docId) {
      cur.ctl.canceled = true;
      cur.ctl.completer?.abort();
      this.steps.changed(before);
      await cur.finished;
    } else if (before.includes(docId)) {
      this.steps.rest(docId);
    }
    if (!this.ids().length) this.clearHold();
    this.steps.changed([...new Set([...before, ...this.ids()])]);
  }

  /** 기다리는 것끼리 자리를 바꾼다 (하고 있는 것은 그대로) */
  move(docId: string, by: -1 | 1): void {
    const list = this.rows().filter((r) => r.doc_id !== this.currentId);
    const i = list.findIndex((r) => r.doc_id === docId);
    const a = list[i];
    const b = list[i + by];
    if (!a || !b) return;
    this.db.run('UPDATE translation_jobs SET sort = ? WHERE doc_id = ?', [b.sort, a.doc_id]);
    this.db.run('UPDATE translation_jobs SET sort = ? WHERE doc_id = ?', [a.sort, b.doc_id]);
    this.steps.changed(this.ids());
  }

  /** 기다리지 않고 바로 다시 (kind를 주면 그 이유로 기다릴 때만) */
  retryNow(kind?: TranslationHold['kind']): void {
    if (!this.hold_ || (kind && this.hold_.kind !== kind)) return;
    this.clearHold();
    this.steps.changed(this.ids());
    void this.loop();
  }

  private clearHold(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.hold_ = null;
  }

  private setHold(kind: TranslationHold['kind'], why: string): void {
    this.clearHold();
    let retryAt: number | null = null;
    if (kind !== 'action') {
      const w = WAITS[kind];
      const wait = testWait || (w.first[this.blocked] ?? w.then);
      if (this.blocked < w.max) retryAt = Date.now() + wait;
      this.blocked++;
    }
    this.hold_ = { kind, why, retryAt };
    if (retryAt) this.timer = setTimeout(() => this.retryNow(), retryAt - Date.now());
    this.steps.held(this.hold_);
  }

  private async loop(): Promise<void> {
    if (this.looping || !this.started) return;
    this.looping = true;
    try {
      while (!this.hold_) {
        const job = this.rows()[0];
        if (!job) break;
        await this.runOne(job.doc_id, JSON.parse(job.options || '{}') as TranslationJobOptions);
      }
    } finally {
      this.looping = false;
    }
  }

  private async runOne(docId: string, options: TranslationJobOptions): Promise<void> {
    const ctl: JobControl = { canceled: false, completer: null, progressed: () => void (this.blocked = 0) };
    let finish = () => {};
    this.current = { docId, ctl, finished: new Promise<void>((r) => (finish = r)) };
    activeTranslation.docId = docId;
    const drop = () => this.db.run('DELETE FROM translation_jobs WHERE doc_id = ?', [docId]);
    try {
      this.steps.changed([docId]);
      await this.steps.run(docId, options, ctl);
      // 멈춘 일은 이미 줄에서 빠졌다. 그 뒤에 다시 맡긴 것이 있으면 지우지 않는다
      if (!ctl.canceled) {
        drop();
        this.blocked = 0;
      }
    } catch (err) {
      if (!ctl.canceled) {
        const detail = this.steps.detailOf(err);
        const kind = holdKindOf(detail);
        if (kind) this.setHold(kind, err instanceof Error ? err.message : String(err));
        else {
          drop();
          this.steps.failed(docId, err);
        }
      }
    } finally {
      this.current = null;
      activeTranslation.docId = '';
      // 실패로 적은 것은 그대로, 멈추거나 기다리게 된 것은 이어서 할 수 있는 상태로
      this.steps.rest(docId);
      finish();
      this.steps.changed([...new Set([docId, ...this.ids()])]);
    }
  }
}
