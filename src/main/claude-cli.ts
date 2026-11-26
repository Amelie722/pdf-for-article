// Claude Code CLI(사용자의 Claude 구독)로 질문에 답한다.
// 셸을 거치지 않고 인자 배열로 실행하며, 도구·MCP·설정 파일은 모두 끄고 빈 임시 폴더에서 돌린다.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AskErrorAction } from '../shared/types';

/** claude 실행 파일을 찾는다. 없으면 '' */
export function findClaudeCli(): string {
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude'];
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter),
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.claude', 'local'),
    process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin') : '',
  ].filter(Boolean);
  for (const dir of dirs) {
    for (const n of names) {
      const p = join(dir, n);
      if (existsSync(p)) return p;
    }
  }
  return '';
}

export interface CliError {
  error: string;
  action?: AskErrorAction;
  detail?: string;
}

/**
 * 자식 프로세스에 넘길 환경 변수. 이 앱을 띄운 쪽(예: 다른 Claude 프로그램)의 CLAUDE_*·ANTHROPIC_* 값이
 * 섞이면 사용자 본인의 로그인 대신 엉뚱한 인증·주소를 쓰게 되므로 뺀다. (설정 폴더 지정 CLAUDE_CONFIG_DIR만 유지)
 */
export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDE|ANTHROPIC)/i.test(k) && k !== 'CLAUDE_CONFIG_DIR') continue;
    env[k] = v;
  }
  return env;
}

export type CliLogin = 'in' | 'out' | 'unknown';

/** `claude auth status`로 로그인 여부 확인 */
export function checkCliLogin(exe: string): Promise<CliLogin> {
  return new Promise((resolve) => {
    if (!exe) return resolve('unknown');
    execFile(exe, ['auth', 'status'], { env: cleanEnv(), timeout: 20000, windowsHide: true }, (_err, stdout) => {
      try {
        resolve(JSON.parse(String(stdout)).loggedIn ? 'in' : 'out');
      } catch {
        resolve('unknown');
      }
    });
  });
}

/**
 * 로그인 창(콘솔)을 열어 `claude auth login`을 실행한다. 사용자는 브라우저에서 승인만 하면 된다.
 * 창이 닫히면 끝난다. (셸 문자열 대신 start 명령에 실행 파일 경로를 따옴표로 넘긴다)
 */
export function openCliLogin(exe: string): Promise<void> {
  return new Promise((resolve) => {
    const child =
      process.platform === 'win32'
        ? spawn('cmd.exe', ['/d', '/c', `start "Claude 로그인" /wait "${exe}" auth login --claudeai`], {
            env: cleanEnv(),
            windowsHide: true,
            windowsVerbatimArguments: true,
          })
        : spawn(exe, ['auth', 'login', '--claudeai'], { env: cleanEnv(), stdio: 'inherit' });
    child.on('error', () => resolve());
    child.on('close', () => resolve());
  });
}

/** `claude --version` → "2.1.332" (못 읽으면 '') */
export function cliVersion(exe: string): Promise<string> {
  return new Promise((resolve) => {
    if (!exe) return resolve('');
    execFile(exe, ['--version'], { env: cleanEnv(), timeout: 20000, windowsHide: true }, (_err, stdout) => {
      resolve(String(stdout).match(/\d+\.\d+\.\d+/)?.[0] ?? '');
    });
  });
}

/** `claude update` 실행. 몇 분 걸릴 수 있다. */
export function updateCli(exe: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(exe, ['update'], { env: cleanEnv(), timeout: 5 * 60 * 1000, windowsHide: true }, (err, stdout, stderr) => {
      const output = `${stdout}\n${stderr}`.trim();
      resolve({ ok: !err && /success|up to date|already/i.test(output), output });
    });
  });
}

export const LOGIN_ERROR = 'Claude Code 로그인이 필요합니다. 아래 [Claude 로그인] 버튼을 눌러 브라우저에서 로그인한 뒤 다시 질문해 주세요.';

/** CLI 오류 문구를 사용자용 한국어 안내로 */
export function cliErrorInfo(detail: string): CliError {
  if (/failed to authenticate|not logged in|oauth (session|token)|please run \/login|authentication_error|invalid api key/i.test(detail))
    return { error: LOGIN_ERROR, action: 'login', detail };
  if (/응답 시간 초과/.test(detail))
    return { error: '답변이 너무 오래 걸려 멈췄습니다. 잠시 후 다시 질문해 주세요.', detail };
  if (/does not support this model|or newer is required|claude update/i.test(detail))
    return {
      error: '이 PC의 Claude Code 버전이 낮아 선택한 모델을 쓸 수 없습니다. [Claude Code 업데이트]를 누르면 업데이트 후 자동으로 다시 질문합니다. 또는 한 단계 낮은 모델로 바꿔 질문할 수 있습니다.',
      action: 'update',
      detail,
    };
  if (/model.*(not found|not available|not supported|invalid)|unknown model/i.test(detail))
    return { error: '선택한 모델을 쓸 수 없습니다. 한 단계 낮은 모델로 바꿔 다시 질문해 보세요.', action: 'model', detail };
  if (/usage limit|limit reached|rate.?limit|quota|too many requests|5-hour|weekly limit/i.test(detail))
    return { error: 'Claude 구독 사용량 한도에 도달했습니다. 한도가 풀린 뒤(보통 몇 시간 안) 다시 질문해 주세요.', detail };
  if (/overloaded|529|server error|5\d\d/i.test(detail))
    return { error: 'Claude 서버가 지금 붐비거나 일시적인 문제가 있습니다. 잠시 후 다시 질문해 주세요.', detail };
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|connection/i.test(detail))
    return { error: '인터넷에 연결할 수 없습니다. 인터넷 연결을 확인한 뒤 다시 질문해 주세요.', detail };
  return { error: 'Claude Code에서 답을 받지 못했습니다. 자세한 내용은 아래 "자세히"를 확인해 주세요.', detail };
}
