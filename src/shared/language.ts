// 문서 언어 판별 (본문 글자 비율).

/** '': 아직 판별 전, ko: 한국어, foreign: 한국어가 아님(영어 등), unknown: 글자가 너무 적어 알 수 없음 */
export type DocLanguage = '' | 'ko' | 'foreign' | 'unknown';

/** 글자가 이보다 적으면 판별하지 않는다 */
const MIN_LETTERS = 200;
/**
 * 본문 전체에서 한글이 이 비율 이상이면 한국어 문서.
 * 실제 라이브러리에서 재 보니 한글 논문은 영문 초록·영어 참고문헌이 많아도 40% 이상, 영어 논문은 (앱이 붙인 글을 빼기 전에도) 2% 이하였다.
 * 첫 쪽만 보면 영문 초록 때문에 한글 논문도 20%대로 떨어지고 표지가 영어면 0%도 나오므로, 꼭 본문 전체로 판별한다.
 */
const KOREAN_RATIO = 0.1;

/** text: 문서 MD. 앱이 넣은 서지 머리와 안내(<!-- … -->)는 한글이라 빼고 센다 */
export function detectLanguage(text: string): DocLanguage {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').replace(/<!--[\s\S]*?-->/g, '');
  const hangul = body.match(/[가-힣]/g)?.length ?? 0;
  const letters = body.match(/\p{L}/gu)?.length ?? 0;
  if (letters < MIN_LETTERS) return 'unknown';
  return hangul / letters >= KOREAN_RATIO ? 'ko' : 'foreign';
}
