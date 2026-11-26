// 한 번 묻고 한 번 받는 Claude 호출 (용어집·번역용). 설정에 따라 구독(Claude Code) 또는 API 키를 쓴다.
import Anthropic from '@anthropic-ai/sdk';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppSettings } from '../shared/types';
import { cleanEnv, cliErrorInfo } from './claude-cli';

export interface CompleteResult {
  text: string;
  usage: unknown;
}

export class CompleteError extends Error {
  constructor(message: string, readonly detail: string) {
    super(message);
  }
}

export interface Completer {
  run(system: string, prompt: string): Promise<CompleteResult>;
  /** 진행 중인 호출을 멈춘다 */
  abort(): void;
}

export function makeCompleter(settings: AppSettings, apiKey: string | null): Completer {
  // 개발용: 레이아웃 시험 때 Claude를 부르지 않고 가짜 번역을 돌려준다 (구독 사용량 절약)
  if (process.env.PAPER_READER_FAKE_TRANSLATE === '1') return fakeCompleter();
  return settings.claudeProvider === 'api' ? apiCompleter(settings.claudeModel, apiKey) : cliCompleter(settings.cliPath, settings.claudeModel);
}

function fakeCompleter(): Completer {
  return {
    abort: () => undefined,
    run: async (_system, prompt) => {
      const m = prompt.match(/<sentences>\s*([\s\S]*?)\s*<\/sentences>/);
      if (!m) return { text: '[{"term": "example", "ko": "예시(example)"}]', usage: null };
      const list = JSON.parse(m[1]) as Array<{ id: string; text: string }>;
      // 원문 길이의 약 80%인 한글 문장 (실제 번역과 비슷한 분량)
      const ko = '가나다라마바사아자차카타파하 ';
      const out = Object.fromEntries(list.map((s) => [s.id, `[번역] ${ko.repeat(Math.max(1, Math.round((s.text.length * 0.5) / ko.length)))}`.trim()]));
      return { text: JSON.stringify(out), usage: null };
    },
  };
}

function cliCompleter(exe: string, model: string): Completer {
  const children = new Set<ReturnType<typeof spawn>>();
  return {
    abort: () => children.forEach((c) => c.kill()),
    run: (system, prompt) =>
      new Promise((resolve, reject) => {
        if (!exe) return reject(new CompleteError('이 PC에서 Claude Code를 찾지 못했습니다.', ''));
        const cwd = join(tmpdir(), 'paper-reader-claude');
        mkdirSync(cwd, { recursive: true });
        const args = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--model', model, '--system-prompt', system];
        const child = spawn(exe, args, { cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        children.add(child);
        let out = '';
        let err = '';
        child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
        child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
        child.stdin.on('error', () => undefined);
        child.stdin.end(prompt, 'utf8');
        child.on('error', (e) => reject(new CompleteError(cliErrorInfo(String(e)).error, String(e))));
        child.on('close', (code) => {
          children.delete(child);
          try {
            const r = JSON.parse(out.trim().split('\n').pop() || '{}');
            if (r.is_error || r.subtype !== 'success') {
              const detail = String(r.result || err || `종료 코드 ${code}`);
              return reject(new CompleteError(cliErrorInfo(detail).error, detail));
            }
            resolve({ text: String(r.result ?? ''), usage: r.usage });
          } catch {
            const detail = err.trim() || out.slice(0, 500) || `종료 코드 ${code}`;
            reject(new CompleteError(code === null ? '중단했습니다.' : cliErrorInfo(detail).error, detail));
          }
        });
      }),
  };
}

function apiCompleter(model: string, apiKey: string | null): Completer {
  const controllers = new Set<AbortController>();
  return {
    abort: () => controllers.forEach((c) => c.abort()),
    run: async (system, prompt) => {
      if (!apiKey) throw new CompleteError('설정에서 Anthropic API 키를 먼저 넣어 주세요.', '');
      const client = new Anthropic({ apiKey });
      const ac = new AbortController();
      controllers.add(ac);
      try {
        const stream = client.messages.stream(
          {
            model,
            max_tokens: 32000,
            system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content: prompt }],
          },
          { signal: ac.signal },
        );
        const final = await stream.finalMessage();
        const text = final.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
        return { text, usage: final.usage };
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        throw new CompleteError(e instanceof Anthropic.APIUserAbortError ? '중단했습니다.' : `Claude API 오류: ${detail}`, detail);
      } finally {
        controllers.delete(ac);
      }
    },
  };
}

/** 답변에서 JSON(객체·배열)을 꺼낸다. ```json 울타리나 앞뒤 설명이 있어도 된다. */
export function extractJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.search(/[[{]/);
  const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
  if (start < 0 || end < start) throw new Error('JSON을 찾지 못했습니다');
  return JSON.parse(body.slice(start, end + 1)) as T;
}
