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
  /** onText: 답이 들어오는 동안 지금까지 받은 글 전체를 알려 준다 (진행률 계산용) */
  run(system: string, prompt: string, onText?: (soFar: string) => void): Promise<CompleteResult>;
  /** 진행 중인 호출을 멈춘다 */
  abort(): void;
}

export function makeCompleter(settings: AppSettings, apiKey: string | null): Completer {
  // 개발용: 레이아웃 시험 때 Claude를 부르지 않고 가짜 번역을 돌려준다 (구독 사용량 절약)
  if (process.env.PAPER_READER_FAKE_TRANSLATE === '1' || process.env.PAPER_READER_FAKE_CLAUDE === '1') return fakeCompleter();
  return settings.claudeProvider === 'api' ? apiCompleter(settings.claudeModel, apiKey) : cliCompleter(settings.cliPath, settings.claudeModel);
}

function fakeCompleter(): Completer {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const dropped = new Set<string>();
  return {
    abort: () => undefined,
    run: async (_system, prompt, onText) => {
      // 시험이 무엇을 몇 번 보냈는지 볼 수 있게 남긴다
      const g = globalThis as { testPrompts?: string[]; testNoFail?: boolean };
      (g.testPrompts ??= []).push(prompt);
      // 여러 논문 질문 시험: 질문에 '없는'이 있으면 "언급 없음", 아니면 첫 [p.N] 쪽의 첫 문장을 근거로
      const cq = prompt.match(/<question>([\s\S]*?)<\/question>/);
      if (cq && prompt.includes('<paper>')) {
        await sleep(600);
        if (/없는/.test(cq[1])) return { text: JSON.stringify({ found: false, answer: '언급 없음', pages: [], quote: '' }), usage: null };
        const pm = prompt.match(/\[p\.(\d+)\]\s*\n+([^\n[]{20,})/);
        const page = pm ? Number(pm[1]) : 1;
        const quote = (pm?.[2] ?? '').replace(/^#+\s*/, '').slice(0, 80);
        return { text: JSON.stringify({ found: true, answer: `[시험 답] ${cq[1].slice(0, 20)} — 표본 30명`, pages: [page], quote }), usage: null };
      }
      // 논문 요약 시험: 정해진 답 (내 연구 주제를 보냈을 때만 연결 제안). 논문에 FAKESUMMARYFAIL이 있으면 실패
      if (prompt.includes('<summary_request/>')) {
        await sleep(500);
        if (prompt.includes('FAKESUMMARYFAIL')) throw new CompleteError('시험용 요약 실패', '');
        const page = Number(prompt.match(/\[p\.(\d+)\]/)?.[1] ?? 1);
        return {
          text: JSON.stringify({
            background: '[시험] 연구를 한 까닭 한 줄: 학생이 생성형 AI를 쓸 때 스스로 생각하는 힘이 어떻게 달라지는지 알려진 것이 적어서 이를 살펴보려고 했다.',
            theory: ['스스로 배우는 힘(자기조절학습)', '구성주의'],
            method: ['설문 30명', '면담', '사전·사후 검사를 한 준실험 설계(quasi-experimental design)', '대응표본 t검정(paired t-test)', '주제 분석(thematic analysis)'],
            procedure: ['대상 모집', '수업 적용', '설문', '분석'],
            surprise: '없음',
            pages: { background: [page], method: [page, page + 1], surprise: [] },
            significance: '[시험] 이 연구의 의의 제안. 이 문장은 실제 요약만큼 길게 써서 창의 높이를 잴 때 쓰려고 넣은 시험용 문장이며, 두세 문장 분량이 되도록 충분히 길게 이어서 적었다. 이 문장은 실제 요약만큼 길게 써서 창의 높이를 잴 때 쓰려고 넣은 시험용 문장이며, 두세 문장 분량이 되도록 충분히 길게 이어서 적었다.',
            connection: prompt.includes('<my_research>') ? '[시험] 내 연구와 이어지는 지점 제안. 이 문장은 실제 요약만큼 길게 써서 창의 높이를 잴 때 쓰려고 넣은 시험용 문장이며, 두세 문장 분량이 되도록 충분히 길게 이어서 적었다. 이 문장은 실제 요약만큼 길게 써서 창의 높이를 잴 때 쓰려고 넣은 시험용 문장이며, 두세 문장 분량이 되도록 충분히 길게 이어서 적었다.' : '',
          }),
          usage: null,
        };
      }
      // 컬렉션 추천 시험: 첫 컬렉션을 고른다
      if (prompt.includes('<collections>')) {
        await sleep(300);
        const first = prompt.match(/\[(C\d+)\]/)?.[1];
        return { text: JSON.stringify({ picks: first ? [{ id: first, reason: '시험용 추천' }] : [], new: first ? '' : '시험 컬렉션', newReason: '' }), usage: null };
      }
      // 실패 시험: 논문에 이 낱말이 있으면 그 단계에서 실패하거나 빈 답을 준다 (그사이 다른 논문으로 바꿔 볼 수 있게 조금 뒤에)
      if (/FAKE(GLOSSARYFAIL|PAGEFAIL|EMPTY)/.test(prompt)) await sleep(2000);
      if (prompt.includes('<paper_excerpt>') && prompt.includes('FAKEGLOSSARYFAIL')) throw new CompleteError('시험용 용어집 실패', '');
      if (prompt.includes('<sentences>') && prompt.includes('FAKEPAGEFAIL') && !g.testNoFail) throw new CompleteError('시험용 번역 실패', '');
      if (prompt.includes('<sentences>') && prompt.includes('FAKEEMPTY')) return { text: '{}', usage: null };
      // 기다리면 풀리는 오류: globalThis.testBlock을 지우면 풀린다 ('limit' | 'network' | 'login')
      const block = (globalThis as { testBlock?: string }).testBlock;
      if (block) throw new CompleteError('시험용 막힘', block === 'limit' ? 'Claude usage limit reached' : block === 'login' ? 'Not logged in' : 'getaddrinfo ENOTFOUND');
      const m = prompt.match(/<sentences>\s*([\s\S]*?)\s*<\/sentences>/);
      if (!m) {
        await sleep(1500);
        return { text: '[{"term": "example", "ko": "예시(example)"}]', usage: null };
      }
      const list = JSON.parse(m[1]) as Array<{ id: string; text: string }>;
      // 원문 길이의 절반쯤 되는 한글 (실제 번역과 비슷한 분량)
      const ko = '가나다라마바사아자차카타파하 ';
      // 시험용: PAPER_READER_FAKE_DROP=1이면 여러 문장 묶음에서 짧은 문장(표 칸)을 처음 한 번은 빼고 답한다 (실제 모델이 가끔 그러듯)
      const drop = (t: string) => process.env.PAPER_READER_FAKE_DROP === '1' && list.length > 1 && t.length <= 14 && !dropped.has(t) && !!dropped.add(t);
      const out = Object.fromEntries(list.filter((s) => !drop(s.text)).map((s) => [s.id, `[번역] ${ko.repeat(Math.max(1, Math.round((s.text.length * 0.5) / ko.length)))}`.trim()]));
      const text = JSON.stringify(out);
      // 진행 표시 시험용으로 조금씩 흘려 보낸다
      for (let i = 1; i <= 8; i++) {
        await sleep(150);
        onText?.(text.slice(0, Math.round((text.length * i) / 8)));
      }
      // 하이라이트 번역은 사용량이 따로 기록되는지도 시험한다
      return { text, usage: prompt.includes('<context_before>') ? { input_tokens: 100, output_tokens: 50 } : null };
    },
  };
}

function cliCompleter(exe: string, model: string): Completer {
  const children = new Set<ReturnType<typeof spawn>>();
  return {
    abort: () => children.forEach((c) => c.kill()),
    run: (system, prompt, onText) =>
      new Promise((resolve, reject) => {
        if (!exe) return reject(new CompleteError('이 PC에서 Claude Code를 찾지 못했습니다.', ''));
        const cwd = join(tmpdir(), 'paper-reader-claude');
        mkdirSync(cwd, { recursive: true });
        const args = [
          '-p',
          '--output-format', 'stream-json',
          '--verbose',
          '--include-partial-messages',
          '--tools', '',
          '--strict-mcp-config',
          '--setting-sources', '',
          '--no-session-persistence',
          '--model', model,
          '--system-prompt', system,
        ];
        const child = spawn(exe, args, { cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        children.add(child);
        let buf = '';
        let err = '';
        let acc = '';
        let result: any = null;
        child.stdout.setEncoding('utf8').on('data', (d: string) => {
          buf += d;
          let i: number;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line) continue;
            let ev: any;
            try {
              ev = JSON.parse(line);
            } catch {
              continue;
            }
            if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta') {
              acc += ev.event.delta.text;
              onText?.(acc);
            } else if (ev.type === 'result') result = ev;
          }
        });
        child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
        child.stdin.on('error', () => undefined);
        child.stdin.end(prompt, 'utf8');
        child.on('error', (e) => reject(new CompleteError(cliErrorInfo(String(e)).error, String(e))));
        child.on('close', (code) => {
          children.delete(child);
          if (!result) {
            const detail = err.trim() || `종료 코드 ${code}`;
            return reject(new CompleteError(code === null ? '중단했습니다.' : cliErrorInfo(detail).error, detail));
          }
          if (result.is_error || result.subtype !== 'success') {
            const detail = String(result.result || err || `종료 코드 ${code}`);
            return reject(new CompleteError(cliErrorInfo(detail).error, detail));
          }
          resolve({ text: String(result.result || acc), usage: result.usage });
        });
      }),
  };
}

function apiCompleter(model: string, apiKey: string | null): Completer {
  const controllers = new Set<AbortController>();
  return {
    abort: () => controllers.forEach((c) => c.abort()),
    run: async (system, prompt, onText) => {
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
        if (onText) stream.on('text', (_delta, snapshot) => onText(snapshot));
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
