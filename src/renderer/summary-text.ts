// 요약 칸의 글 ↔ 목록 바꾸기 (화면과 무관).

/** 쉼표·줄바꿈으로 나눈다. 괄호 안의 쉼표는 나누지 않는다: "스스로 배우는 힘(자기조절학습, SRL)"은 한 개 */
export function splitKeywords(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if ('([（［'.includes(ch)) depth++;
    else if (')]）］'.includes(ch)) depth = Math.max(0, depth - 1);
    // 닫지 않은 괄호가 있어도 줄이 바뀌면 다음 항목이다
    if (ch === '\n') depth = 0;
    if (ch === '\n' || (!depth && ',，、'.includes(ch))) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** 화살표·줄바꿈으로 나눈다 (쉼표는 한 단계 안에서 쓸 수 있다) */
export const splitSteps = (text: string): string[] =>
  text
    .split(/→|->|=>|⇒|\n/)
    .map((x) => x.trim())
    .filter(Boolean);

export const joinItems = (list: string[], sep: string): string => list.join(sep);
