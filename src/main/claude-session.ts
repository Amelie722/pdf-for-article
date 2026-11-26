// Claude Code 대화 세션: 논문마다 세션 하나를 이어 쓴다 (지금 이 대화창처럼 맥락을 Claude Code가 들고 있음).
// - 열려 있는 논문의 Claude Code 프로세스를 하나만 띄워 두고, 질문은 stdin(stream-json)으로 이어서 보낸다.
// - 앱을 껐다 켜거나 10분 넘게 쉬면 프로세스는 닫고, 다음 질문 때 --resume <세션ID>로 이어 간다.
// - 이어 가기가 안 되면(기록 삭제 등) 저장된 대화를 담아 새 세션을 연다.
import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CliError, cleanEnv, cliErrorInfo } from './claude-cli';

const IDLE_CLOSE_MS = 10 * 60 * 1000; // 쉬는 프로세스 정리
const SILENT_TIMEOUT_MS = 3 * 60 * 1000; // 답 도중 아무 출력이 없으면 멈춤

export interface TurnResult {
  text: string;
  sessionId: string;
  error?: CliError;
  aborted?: boolean;
  /** 이어 가기에 실패해 새 세션으로 시작했는지 */
  restarted?: boolean;
  /** 이번 답변의 토큰 사용량 (Claude Code result.usage 그대로) */
  usage?: unknown;
}

interface Turn {
  text: string;
  onDelta(t: string): void;
  resolve(r: { text: string; error?: string; aborted?: boolean; usage?: unknown }): void;
  timer: NodeJS.Timeout;
}

interface Live {
  docId: string;
  model: string;
  child: ChildProcessWithoutNullStreams;
  sessionId: string;
  stderr: string;
  turn: Turn | null;
  idle: NodeJS.Timeout | null;
  dead: boolean;
  aborted: boolean;
}

export class ClaudeSessions {
  private live: Live | null = null;

  constructor(private readonly cwd: string) {
    mkdirSync(cwd, { recursive: true });
  }

  /** 질문 하나. sessionId가 있으면 이어 가고, 없거나 실패하면 firstPrompt()로 새 세션을 연다. */
  async ask(opts: {
    exe: string;
    model: string;
    system: string;
    docId: string;
    sessionId: string | null;
    /** 새 세션 첫 메시지 (논문 본문 + 저장된 대화 + 질문) */
    firstPrompt(): string;
    /** 이어 갈 때 보낼 메시지 (질문만) */
    followUp: string;
    onDelta(t: string): void;
  }): Promise<TurnResult> {
    const cur = this.live;
    if (cur && (cur.docId !== opts.docId || cur.model !== opts.model || cur.dead || (opts.sessionId && cur.sessionId && cur.sessionId !== opts.sessionId)))
      this.close();

    const canContinue = !!this.live || !!opts.sessionId;
    if (!this.live) this.live = this.start(opts, opts.sessionId);
    const r = await this.send(this.live, canContinue ? opts.followUp : opts.firstPrompt(), opts.onDelta);
    const sid = this.live?.sessionId || opts.sessionId || '';
    if (r.aborted) return { text: r.text, sessionId: sid, aborted: true };

    // 이어 가기 실패 → 새 세션으로 한 번 더
    if (r.error && canContinue && !r.text && /no conversation found|session.*not found|could not (resume|find)/i.test(r.error)) {
      this.close();
      this.live = this.start(opts, null);
      const r2 = await this.send(this.live, opts.firstPrompt(), opts.onDelta);
      const sid2 = this.live?.sessionId ?? '';
      if (r2.aborted) return { text: r2.text, sessionId: sid2, aborted: true, restarted: true };
      return { text: r2.text, sessionId: sid2, error: r2.error ? cliErrorInfo(r2.error) : undefined, restarted: true, usage: r2.usage };
    }
    return { text: r.text, sessionId: sid, error: r.error ? cliErrorInfo(r.error) : undefined, usage: r.usage };
  }

  /** 답변 중단: 프로세스를 닫는다 (세션 기록은 남아 다음에 이어 간다) */
  abort(): void {
    if (this.live) this.live.aborted = true;
    this.close();
  }

  /** 이 논문의 프로세스를 닫는다 */
  closeDoc(docId: string): void {
    if (this.live?.docId === docId) this.close();
  }

  close(): void {
    const l = this.live;
    this.live = null;
    if (!l) return;
    if (l.idle) clearTimeout(l.idle);
    l.dead = true;
    try {
      l.child.stdin.end();
    } catch {
      /* 이미 닫힘 */
    }
    l.child.kill();
  }

  /** Claude Code가 이 PC에 남긴 세션 기록 파일을 지운다 (실패해도 무시) */
  deleteSessionFile(sessionId: string): void {
    const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    const file = join(base, 'projects', this.cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {
      /* 무시 */
    }
  }

  private start(opts: { exe: string; model: string; system: string; docId: string }, resume: string | null): Live {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--tools', '', // 파일 읽기·명령 실행 등 모든 도구 끔
      '--strict-mcp-config',
      '--setting-sources', '',
      '--model', opts.model,
      '--system-prompt', opts.system,
      ...(resume ? ['--resume', resume] : []),
    ];
    const child = spawn(opts.exe, args, { cwd: this.cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const l: Live = { docId: opts.docId, model: opts.model, child, sessionId: resume ?? '', stderr: '', turn: null, idle: null, dead: false, aborted: false };
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (l.turn) this.touch(l.turn, l);
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.onLine(l, line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => (l.stderr += d));
    child.stdin.on('error', () => undefined);
    const finish = (detail: string) => {
      l.dead = true;
      if (this.live === l) this.live = null;
      const t = l.turn;
      l.turn = null;
      if (!t) return;
      clearTimeout(t.timer);
      t.resolve(l.aborted ? { text: t.text, aborted: true } : { text: t.text, error: detail });
    };
    child.on('error', (err) => finish(String(err)));
    child.on('close', (code) => finish(l.stderr.trim() || `Claude Code가 종료되었습니다 (코드 ${code})`));
    return l;
  }

  private onLine(l: Live, line: string): void {
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev.session_id && !l.sessionId) l.sessionId = ev.session_id;
    if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) l.sessionId = ev.session_id;
    const t = l.turn;
    if (!t) return;
    if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta') {
      t.text += ev.event.delta.text;
      t.onDelta(ev.event.delta.text);
    } else if (ev.type === 'result') {
      l.turn = null;
      clearTimeout(t.timer);
      if (ev.is_error || ev.subtype !== 'success') {
        t.resolve({ text: t.text, error: String(ev.result || l.stderr.trim() || ev.subtype || '알 수 없는 오류') });
        return;
      }
      if (!t.text && typeof ev.result === 'string') {
        t.text = ev.result;
        t.onDelta(ev.result);
      }
      t.resolve({ text: t.text, usage: ev.usage });
      // 한동안 질문이 없으면 프로세스를 닫는다 (세션은 남아 있어 이어 갈 수 있다)
      l.idle = setTimeout(() => this.live === l && this.close(), IDLE_CLOSE_MS);
    }
  }

  private touch(t: Turn, l: Live): void {
    clearTimeout(t.timer);
    t.timer = setTimeout(() => {
      l.stderr += '\n응답 시간 초과';
      if (this.live === l) this.close();
      else l.child.kill();
    }, SILENT_TIMEOUT_MS);
  }

  private send(l: Live, content: string, onDelta: (t: string) => void): Promise<{ text: string; error?: string; aborted?: boolean; usage?: unknown }> {
    if (l.idle) clearTimeout(l.idle);
    l.stderr = '';
    return new Promise((resolve) => {
      const turn: Turn = { text: '', onDelta, resolve, timer: setTimeout(() => undefined, 0) };
      l.turn = turn;
      this.touch(turn, l);
      l.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
    });
  }
}
