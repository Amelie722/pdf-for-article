// Claude 모델별 API 정가 (100만 토큰당 달러). 구독 사용 시에는 "API로 했다면" 참고값으로만 쓴다.
import type { TokenUsage } from './types';

interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

const PRICES: Record<string, Price> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
};

/** 캐시 쓰기는 입력 단가의 1.25배 (5분 캐시) */
export function costUsd(model: string, u: Omit<TokenUsage, 'costUsd'>): number {
  const p = PRICES[model];
  if (!p) return 0;
  return (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.input * 1.25) / 1_000_000;
}

export const fmtTokens = (n: number) => n.toLocaleString('ko-KR');
export const fmtUsd = (n: number) => (n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
