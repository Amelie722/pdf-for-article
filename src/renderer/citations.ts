// Claude 답변의 근거 블록(```citations [...] ```) 읽기와 본문 표시.
import { escapeHtml, renderMarkdown } from './ui';

export interface Citation {
  id: number;
  page: number;
  quote: string;
  ko: string;
  lang: string;
}

const BLOCK = /```citations\s*([\s\S]*?)```/;

/** 답변을 본문과 근거 목록으로 나눈다. 블록이 없거나 깨졌으면 citations는 null (예전 답변 호환). */
export function parseAnswer(content: string): { body: string; citations: Citation[] | null } {
  const m = content.match(BLOCK);
  if (!m) return { body: stripPartialBlock(content), citations: null };
  const body = content.replace(BLOCK, '').trim();
  try {
    const raw = JSON.parse(m[1]) as unknown;
    if (!Array.isArray(raw)) return { body, citations: null };
    const citations = raw
      .map((c: any) => ({
        id: Number(c.id),
        page: Number(c.page),
        quote: String(c.quote ?? '').trim(),
        ko: String(c.ko ?? '').trim(),
        lang: String(c.lang ?? '').trim().toLowerCase(),
      }))
      .filter((c) => c.id > 0 && c.page > 0 && c.quote);
    return { body, citations: citations.length ? citations : null };
  } catch {
    return { body, citations: null };
  }
}

/** 스트리밍 중: 아직 덜 온 근거 블록은 숨긴다 */
function stripPartialBlock(s: string): string {
  const i = s.indexOf('```citations');
  if (i >= 0) return s.slice(0, i).trimEnd();
  return s.replace(/`{1,3}c?i?t?a?t?i?o?n?s?$/, '').trimEnd();
}

/** 답변 HTML: [n]을 근거 칩으로 바꾸고, 아래에 근거 목록을 붙인다 */
export function renderAnswer(content: string): string {
  const { body, citations } = parseAnswer(content);
  let html = renderMarkdown(body);
  if (!citations) return html;
  const byId = new Map(citations.map((c) => [c.id, c]));
  const tip = (c: Citation) => escapeHtml(`p.${c.page} 원문: ${c.quote}${c.ko ? `\n번역: ${c.ko}` : ''}`);
  html = html.replace(/\[(\d+)\]/g, (all, n) => {
    const c = byId.get(Number(n));
    return c ? `<a href="#" class="cite-chip" data-cite="${c.id}" title="${tip(c)}">${c.id}</a>` : all;
  });
  const list = citations
    .map(
      (c) => `<li><a href="#" class="cite-chip" data-cite="${c.id}" title="${tip(c)}">${c.id}</a>
        <span class="cite-page">p.${c.page}</span> <span class="cite-quote">${escapeHtml(c.quote)}</span></li>`,
    )
    .join('');
  return `${html}<div class="cite-list"><b>근거</b> <small>(번호를 누르면 본문에서 찾아 표시합니다)</small><ul>${list}</ul></div>`;
}
