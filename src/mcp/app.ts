// MCP 서버가 켜져 있는 앱에 일을 부탁하는 부분 (앱 쪽: main/modules/claude-link.ts). 앱이 꺼져 있으면 켤 수도 있다.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { basename, join } from 'node:path';
import { hidePaths, LINK_FILE, type LinkFile } from './schema';

const OFF = '앱의 설정에서 "Claude에서 이 앱 쓰기"가 꺼져 있어요. 사용자가 논문 리더의 설정 > Claude 연결에서 켜야 해요.';
const CLOSED = '논문 리더가 꺼져 있어요. 사용자에게 앱을 켜 달라고 해 주세요.';
const PIPE = /^\\\\\.\\pipe\\paper-reader-[0-9a-f]{32}$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class NotRunning extends Error {}

export class AppLink {
  /** 지금 앱을 켜는 중이면 그 일 (부탁이 한꺼번에 여럿 와도 한 번만 켠다) */
  private starting: Promise<LinkFile> | null = null;

  constructor(private readonly dir: string) {}

  private async link(): Promise<LinkFile | null> {
    try {
      const l = JSON.parse(await readFile(join(this.dir, LINK_FILE), 'utf8')) as LinkFile;
      return l?.version === 1 ? l : null;
    } catch {
      return null;
    }
  }

  private send(l: LinkFile, name: string, params: unknown, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      // 정해진 모양의 이 PC 안 통로에만 연결한다 (네트워크의 통로로 열쇠를 보내지 않게)
      if (!l.pipe || !l.token || !PIPE.test(l.pipe)) return reject(new NotRunning());
      let buf = '';
      let connected = false;
      const c = connect(l.pipe, () => {
        connected = true;
        c.write(`${JSON.stringify({ token: l.token, name, params })}\n`);
      });
      const timer = setTimeout(() => c.destroy(new Error('앱이 제때 답하지 않았어요. 앱 창을 확인해 주세요. 이미 실행됐을 수 있으니, 다시 부탁하기 전에 결과부터 확인하세요.')), timeoutMs);
      c.setEncoding('utf8').on('data', (t: string) => (buf += t));
      c.on('error', (err) => {
        clearTimeout(timer);
        reject(connected ? err : new NotRunning());
      });
      c.on('close', () => {
        clearTimeout(timer);
        try {
          const r = JSON.parse(buf) as { ok: boolean; result?: unknown; error?: string };
          if (r.ok) resolve(r.result);
          else reject(new Error(hidePaths(r.error ?? '앱이 처리하지 못했어요.')));
        } catch {
          reject(new Error('앱과의 연결이 끊겼어요. 이미 실행됐을 수 있으니, 다시 부탁하기 전에 결과부터 확인하세요.'));
        }
      });
    });
  }

  /** 앱에 부탁한다. launch면 앱이 꺼져 있을 때 켠다 (사용자가 설정에서 허용했을 때만. 켜면 줄에 남은 번역도 이어진다) */
  async call(name: string, params: unknown, opts: { launch?: boolean; timeoutMs?: number } = {}): Promise<unknown> {
    const timeoutMs = opts.timeoutMs ?? 75_000;
    const l = await this.link();
    if (!l) throw new Error('논문 리더와 연결할 수 없어요. 앱을 새 버전으로 한 번 켜고, 설정 > Claude 연결에서 허용해야 해요.');
    if (!l.enabled) throw new Error(OFF);
    try {
      return await this.send(l, name, params, timeoutMs);
    } catch (err) {
      if (!(err instanceof NotRunning)) throw err;
    }
    if (!opts.launch) throw new Error(CLOSED);
    this.starting ??= this.start(l).finally(() => (this.starting = null));
    const now = await this.starting;
    try {
      return await this.send(now, name, params, timeoutMs);
    } catch (err) {
      throw err instanceof NotRunning ? new Error(CLOSED) : err;
    }
  }

  /** 앱을 켜고, 새 통로가 열릴 때까지 기다린다. 앱은 통로를 연 뒤에 파일에 적는다 */
  private async start(l: LinkFile): Promise<LinkFile> {
    const opened = async () => {
      const now = await this.link();
      if (now?.enabled === false) throw new Error(OFF);
      return now?.pipe && now.token !== l.token ? now : null;
    };
    // 확인하는 사이에 사용자나 다른 부탁이 이미 켰으면 또 켜지 않는다
    const already = await opened();
    if (already) return already;
    this.launch(l);
    for (const end = Date.now() + 40_000; Date.now() < end; ) {
      await sleep(500);
      const now = await opened();
      if (now) return now;
    }
    throw new Error('앱을 켜려고 했지만 연결되지 않았어요. 사용자에게 논문 리더를 켜 달라고 해 주세요.');
  }

  private launch(l: LinkFile): void {
    const { exe, args, cwd } = l.launch ?? {};
    // 앱이 적어 둔 앱 자신만 켠다
    if (typeof exe !== 'string' || !/^(electron|PaperReader)\.exe$/i.test(basename(exe)) || !existsSync(exe) || !Array.isArray(args) || args.length > 1 || args.some((a) => typeof a !== 'string' || a.startsWith('-'))) throw new Error(CLOSED);
    // Claude 앱의 Node는 이 값을 켜 두는데, 넘어가면 논문 리더가 창 없이 Node로 켜진다
    const env = { ...process.env };
    for (const k of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE']) delete env[k];
    const child = spawn(exe, args, { cwd: existsSync(cwd) ? cwd : undefined, env, detached: true, stdio: 'ignore' });
    child.on('error', (err) => console.error('앱을 켜지 못함', err.message));
    child.unref();
  }
}
