// 쪽 배치(extractLayout 결과) → Markdown.
// - 쪽마다 <!-- p.N --> 표시 (나중에 답의 근거 쪽을 가리키려고)
// - 절 제목을 ## / ### 로 (표준 절: 초록·서론·이론적 배경·방법·결과·논의·결론·참고문헌, 한글·영어)
// - 머리말·꼬리말·쪽 번호처럼 여러 쪽에 되풀이되는 줄은 뺀다. 쪽 아래 각주는 그 쪽 끝으로 모은다
// - 2단 편집: 가로 전체를 차지하는 덩어리(제목·큰 그림 설명 등)를 경계로 띠를 나누고, 띠 안에서 왼쪽 단 → 오른쪽 단
// - 표: 자동으로 찾은 칸을 행·열로 묶어 Markdown 표로 (칸 나눔이 틀릴 수 있다)
import { MD_CONVERTER, MD_VERSION, type MarkdownMeta } from '../shared/markdown';
import type { LayoutBlock, LayoutPage } from './translate-extract';

/** 표준 절 이름 → 비교용 열쇠 */
const STANDARD: Array<[RegExp, string]> = [
  [/^(abstract|summary|초\s*록|요\s*약|국문\s*초록|영문\s*초록)$/i, 'abstract'],
  [/^(keywords?|key\s*words|index\s+terms|주제어|핵심어|키워드)$/i, 'keywords'],
  [/^(introduction|background|서\s*론|들어가며|머리말|연구의\s*필요성(?:\s*및\s*목적)?)$/i, 'introduction'],
  [/^(related\s+works?|literature\s+review|theoretical\s+(?:background|framework)|이론적\s*배경|선행\s*연구(?:\s*고찰)?|문헌\s*고찰)$/i, 'background'],
  [/^(methods?|methodology|materials?\s+and\s+methods?|research\s+methods?|study\s+design|연구\s*방법(?:론)?|연구\s*설계|연구\s*절차)$/i, 'method'],
  [/^(results?|findings|results?\s+and\s+discussion|연구\s*결과|결과(?:\s*및\s*논의)?|분석\s*결과)$/i, 'results'],
  [/^(discussion(?:\s+and\s+conclusions?)?|general\s+discussion|논\s*의|고\s*찰|논의\s*및\s*시사점)$/i, 'discussion'],
  [/^(conclusions?|concluding\s+remarks|conclusions?\s+and\s+(?:future\s+work|implications)|결\s*론|맺음말|결론\s*및\s*(?:제언|시사점|논의)|논의\s*및\s*결론)$/i, 'conclusion'],
  [/^(limitations?(?:\s+and\s+future\s+(?:work|research|directions))?|future\s+work|제\s*언|한계(?:\s*및\s*제언)?)$/i, 'limitations'],
  [/^(acknowledge?ments?|감사의\s*글|사\s*사)$/i, 'acknowledgements'],
  [/^(references|bibliography|literature\s+cited|works\s+cited|참고\s*문헌)$/i, 'references'],
  [/^(appendix|appendices|부\s*록)(\s+[A-Z0-9].*)?$/i, 'appendix'],
];

/**
 * 절 번호: "1." "2.3" "4.5.1." (뒤에 띄어쓰기 필수: "0.49이다" 같은 숫자를 번호로 보지 않게),
 * "III." "Ⅱ." "A." "가." "제2장"
 */
const NUM = /^(?:(?:[1-9]\d?(?:\.\d{1,2}){0,3}\.?\s+)|(?:[IVX]{1,5}\.\s*)|(?:[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]\.?\s*)|(?:[A-H]\.\s+)|(?:[가-하]\.\s*)|(?:제\s*\d+\s*[장절]\s*))/;
const SUB = /^(?:[1-9]\d?\.\d|[A-H]\.\s|[가-하]\.)/;

const standardKey = (heading: string): string | undefined => {
  const t = heading.replace(NUM, '').replace(/[:：.]\s*$/, '').trim();
  return STANDARD.find(([re]) => re.test(t))?.[1];
};

/** 문단처럼 보이는지: 긴 글, 또는 마침표로 끝나는 여러 낱말 */
const looksLikeSentence = (t: string) => t.length > 90 || (/[.。]\s*$/.test(t) && t.split(' ').length > 6);
const CAPTION = /^(fig(?:ure)?\.?|table|tab\.|그림|표|<표>|\[표|\[그림)\s*\d/i;
const startsLikeHeading = (t: string) => /^[A-Z0-9가-힣ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ"“'(]/.test(t);

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)] ?? 0;
};

/** 본문 글자 크기·글꼴: 글자 수로 가중한 가운데값·가장 흔한 글꼴 */
function bodyOf(pages: LayoutPage[]): { size: number; font: string } {
  const sizes: number[] = [];
  const fonts = new Map<string, number>();
  for (const p of pages)
    for (const b of p.blocks) {
      if (b.cell) continue;
      for (let k = 0; k < b.text.length; k += 20) sizes.push(Math.round(b.size * 4) / 4);
      fonts.set(b.font, (fonts.get(b.font) ?? 0) + b.text.length);
    }
  return { size: median(sizes) || 10, font: [...fonts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '' };
}

/** 머리말·꼬리말 찾기: 위·아래 여백 근처에서 여러 쪽에 되풀이되는 글(숫자는 같게 본다)과 쪽 번호만 있는 줄 */
function marginKeyOf(b: LayoutBlock, p: LayoutPage): string | null {
  const [, y0, , y1] = p.view;
  const H = y1 - y0;
  const nearTop = b.bottom > y1 - H * 0.1;
  const nearBottom = b.top < y0 + H * 0.1;
  if (!(nearTop || nearBottom) || b.lines > 3) return null;
  return (nearTop ? 'T:' : 'B:') + b.text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
}
const PAGE_NO = /^(?:[-–—]?\s*\d{1,4}\s*[-–—]?|\d{1,4}\s*\/\s*\d{1,4}|page\s+\d+(?:\s+of\s+\d+)?|p\.\s*\d+)$/i;

function removeMargins(pages: LayoutPage[]): LayoutPage[] {
  const count = new Map<string, number>();
  for (const p of pages) {
    const seen = new Set<string>();
    for (const b of p.blocks) {
      const k = marginKeyOf(b, p);
      if (k && !seen.has(k)) (seen.add(k), count.set(k, (count.get(k) ?? 0) + 1));
    }
  }
  const minRepeat = Math.max(2, Math.ceil(pages.length * 0.3));
  return pages.map((p) => ({
    ...p,
    blocks: p.blocks.filter((b) => {
      const k = marginKeyOf(b, p);
      if (!k) return true;
      if (PAGE_NO.test(b.text)) return false;
      return pages.length < 3 || (count.get(k) ?? 0) < minRepeat;
    }),
  }));
}

/** 읽는 순서: 가로 전체 덩어리를 경계로 띠를 나누고, 띠 안에서는 왼쪽 단 → 오른쪽 단, 각 단은 위에서 아래로 */
function readingOrder(p: LayoutPage): LayoutBlock[] {
  const [x0, , x1] = p.view;
  const mid = (x0 + x1) / 2;
  const side = (b: LayoutBlock) => (b.x1 <= mid + 6 ? 0 : b.x0 >= mid - 6 ? 1 : 2);
  const colChars = p.blocks.filter((b) => side(b) !== 2).reduce((n, b) => n + b.text.length, 0);
  const allChars = p.blocks.reduce((n, b) => n + b.text.length, 0) || 1;
  // 한 단 편집: 위에서 아래로만
  if (colChars < allChars * 0.4 || !p.blocks.some((b) => side(b) === 1 && b.text.length > 40)) {
    return [...p.blocks].sort((a, b) => b.top - a.top || a.x0 - b.x0);
  }
  const fulls = p.blocks.filter((b) => side(b) === 2).sort((a, b) => b.top - a.top);
  const band = (b: LayoutBlock) => fulls.filter((f) => f.top > b.top + 1).length;
  const out: LayoutBlock[] = [];
  for (let i = 0; i <= fulls.length; i++) {
    const cols = p.blocks.filter((b) => side(b) !== 2 && band(b) === i);
    for (const s of [0, 1]) out.push(...cols.filter((b) => side(b) === s).sort((a, b) => b.top - a.top || a.x0 - b.x0));
    if (i < fulls.length) out.push(fulls[i]);
  }
  return out;
}

/** 쪽 아래 각주: 본문보다 작은 글씨이고, 그 아래(같은 단)에 본문 크기 글이 없는 덩어리 */
function isFootnote(b: LayoutBlock, p: LayoutPage, body: number): boolean {
  const [x0, y0, x1, y1] = p.view;
  if (b.cell || b.size > body * 0.88 || b.top > y0 + (y1 - y0) * 0.35) return false;
  if (CAPTION.test(b.text)) return false;
  const mid = (x0 + x1) / 2;
  const sameCol = (o: LayoutBlock) => (b.x1 <= mid + 6 ? o.x0 < mid : b.x0 >= mid - 6 ? o.x1 > mid : true);
  return !p.blocks.some((o) => o !== b && !o.cell && o.size >= body * 0.95 && o.top < b.top && sameCol(o) && o.text.length > 30);
}

/**
 * 이어진 표 칸들 → Markdown 표. 높이로 행을, 칸의 오른쪽 끝으로 열을 나눈다
 * (표 찾기가 칸의 오른쪽 끝을 세로 칸 경계에 맞춰 두므로, 가운데 정렬된 칸도 같은 열로 모인다). 열이 하나면 표가 아니라 문단으로
 */
function tableMd(cells: LayoutBlock[]): string | null {
  const tol = Math.max(...cells.map((c) => c.size)) * 1.2;
  const ends: number[] = [];
  for (const x of cells.map((c) => c.x1).sort((a, b) => a - b)) if (!ends.length || x - ends[ends.length - 1] > tol) ends.push(x);
  if (ends.length < 2) return null;
  const starts = ends;
  const colOf = (c: LayoutBlock) => {
    let k = 0;
    for (let j = 1; j < ends.length; j++) if (Math.abs(ends[j] - c.x1) < Math.abs(ends[k] - c.x1)) k = j;
    return k;
  };
  const rows: LayoutBlock[][] = [];
  for (const c of [...cells].sort((a, b) => b.top - a.top || a.x0 - b.x0)) {
    const row = rows.find((r) => Math.abs(r[0].top - c.top) < Math.max(r[0].size, c.size) * 0.6);
    if (row) row.push(c);
    else rows.push([c]);
  }
  if (rows.length < 2) return null;
  const esc = (t: string) => t.replace(/\|/g, '\\|');
  const line = (r: LayoutBlock[]) => {
    const t: string[] = new Array(starts.length).fill('');
    for (const c of r) {
      const k = colOf(c);
      t[k] = t[k] ? `${t[k]} ${esc(c.text)}` : esc(c.text);
    }
    return `| ${t.join(' | ')} |`;
  };
  return ['<!-- 표: 자동으로 칸을 나눔 (틀릴 수 있음) -->', line(rows[0]), `|${' --- |'.repeat(starts.length)}`, ...rows.slice(1).map(line)].join('\n');
}

const yamlStr = (s: string) => JSON.stringify(s);

export interface BuiltMarkdown {
  status: 'ok' | 'notext';
  md: string;
  sections: Array<{ key: string; title: string; page: number }>;
}

type Piece = { kind: 'text' | 'heading' | 'raw'; text: string; level?: number };

export function buildMarkdown(input: LayoutPage[], meta: MarkdownMeta, now = new Date()): BuiltMarkdown {
  const letters = input.reduce((n, p) => n + p.blocks.reduce((m, b) => m + (b.text.match(/[A-Za-z가-힣]/g)?.length ?? 0), 0), 0);
  // 스캔본은 글자가 거의 0이다. 짧은 일반 문서(영수증 등)를 "글자 없음"으로 잘못 보지 않게 문턱은 낮게 둔다
  if (letters < 10) return { status: 'notext', md: '', sections: [] };

  const pages = removeMargins(input);
  const body = bodyOf(pages);
  const sections: BuiltMarkdown['sections'] = [];
  const out: string[] = [];
  const title = meta.title || meta.fileName.replace(/\.pdf$/i, '');
  const normTitle = title.toLowerCase().replace(/[^a-z0-9가-힣]/g, '');
  let inRefs = false;
  /** 첫 쪽 앞머리(학술지 이름·저자·소속): 초록이나 첫 절 제목이 나오기 전까지는 크기로 제목을 정하지 않는다 */
  let front = true;

  for (const p of pages) {
    out.push('', `<!-- p.${p.page} -->`, '');
    if (p.page > 1) front = false;
    const notes = p.blocks.filter((b) => isFootnote(b, p, body.size));
    const blocks = readingOrder(p).filter((b) => !notes.includes(b));
    const maxSize = Math.max(0, ...p.blocks.map((b) => b.size));
    const pieces: Piece[] = [];
    const push = (pc: Piece) => {
      // 문단이 단·덩어리 경계에서 끊긴 것(앞이 문장 끝이 아니고 뒤가 소문자로 시작)은 이어 붙인다
      // (한글: 앞이 마침표 없이 한글·괄호로 끝나고 뒤가 한글로 시작하면. 그림·표 설명은 잇지 않는다)
      const last = pieces[pieces.length - 1];
      const joinable = pc.kind === 'text' && last?.kind === 'text' && !CAPTION.test(last.text) && !CAPTION.test(pc.text);
      if (joinable && !/[.!?:;。)\]"”]$/.test(last.text) && /^[a-z]/.test(pc.text)) {
        last.text = /[A-Za-z]-$/.test(last.text) ? last.text.slice(0, -1) + pc.text : `${last.text} ${pc.text}`;
        return;
      }
      if (joinable && /[가-힣)]$/.test(last.text) && !/다\.?$/.test(last.text) && /^[가-힣]/.test(pc.text)) {
        last.text = `${last.text} ${pc.text}`;
        return;
      }
      pieces.push(pc);
    };
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      // 표: 이어진 칸을 모아 한 번에 (열이 하나뿐이면 표가 아니므로 문단으로)
      if (b.cell) {
        const first = i;
        const run = [b];
        while (blocks[i + 1]?.cell) run.push(blocks[++i]);
        const t = tableMd(run);
        if (t) {
          pieces.push({ kind: 'raw', text: t });
        } else {
          // 표가 아니었다: 보통 덩어리로 다시 처리한다 (절 제목도 찾게)
          for (const c of run) c.cell = false;
          i = first - 1;
        }
        continue;
      }
      const t = b.text;
      // 첫 쪽의 논문 제목(가장 큰 글씨)은 맨 위 # 제목과 겹치므로 뺀다
      if (p.page === 1 && b.size >= maxSize - 0.01 && b.size >= body.size * 1.25) {
        const n = t.toLowerCase().replace(/[^a-z0-9가-힣]/g, '');
        if (normTitle && (n.includes(normTitle.slice(0, 20)) || normTitle.includes(n.slice(0, 20)))) continue;
      }
      // "Abstract: 본문…" "Abstract—본문…" "초록 본문…"처럼 절 이름과 내용이 한 덩어리
      const inline = t.match(/^(abstract|초\s*록|요\s*약)\s*(?:[:：.\-—–]\s*|\s+)(.{40,})$/is);
      if (inline) {
        front = false;
        sections.push({ key: 'abstract', title: inline[1], page: p.page });
        pieces.push({ kind: 'heading', level: 2, text: inline[1] }, { kind: 'text', text: inline[2] });
        continue;
      }
      const short = b.lines <= 3 && t.length <= 120 && !looksLikeSentence(t) && startsLikeHeading(t) && !CAPTION.test(t);
      const key = short ? standardKey(t) : undefined;
      const numbered = short && b.size >= body.size * 0.97 && NUM.test(t) && /[A-Za-z가-힣]/.test(t.replace(NUM, '').slice(0, 2));
      const big = short && b.lines <= 2 && b.size >= body.size * 1.15 && t.length >= 3;
      // 본문 크기지만 다른 글꼴(굵게 등)의 짧은 줄이고, 바로 뒤가 본문 문단이면 소제목
      const next = blocks[i + 1];
      // (문장 부호가 든 줄·문장이 이어지는 줄은 제외: 한글 논문은 영문·숫자가 많은 줄의 글꼴이 달라 보이고, 굵은 첫머리 줄은 문단의 일부)
      const styled =
        short && b.lines <= 2 && t.length <= 80 && b.font !== body.font && b.size >= body.size * 0.95 &&
        !/[,;]|[.!?]\s|[.)\]]$/.test(t) &&
        !!next && !next.cell && next.font === body.font && next.text.length > 100 && !/^[a-z]/.test(next.text);
      let level = 0;
      if (key) level = SUB.test(t) ? 3 : 2;
      else if (!inRefs && numbered && !front) level = SUB.test(t) ? 3 : 2;
      else if (!inRefs && !front && big) level = 2;
      else if (!inRefs && !front && styled) level = 3;
      // 앞머리가 끝났는지: 표준 절 또는 1번 절 제목이 처음 나올 때
      if (front && (key || (numbered && /^(?:1\.?|I\.|Ⅰ\.?)\s/.test(t)))) {
        front = false;
        if (!key) level = 2;
      }
      if (level) {
        if (key === 'references') inRefs = true;
        else if (key === 'appendix') inRefs = false;
        sections.push({ key: key ?? '', title: t, page: p.page });
        pieces.push({ kind: 'heading', level, text: t });
      } else push({ kind: 'text', text: t });
    }
    for (const pc of pieces) out.push(pc.kind === 'heading' ? `${'#'.repeat(pc.level!)} ${pc.text}` : pc.text, '');
    if (notes.length) out.push('<!-- 쪽 아래 글(각주 등) -->', ...notes.sort((a, b) => b.top - a.top).map((n) => `> ${n.text}`), '');
  }

  const head = [
    '---',
    `title: ${yamlStr(title)}`,
    `kind: ${meta.isPaper ? 'paper' : 'document'}`,
    `authors: [${meta.authors.map(yamlStr).join(', ')}]`,
    `year: ${meta.year ?? ''}`,
    `journal: ${yamlStr(meta.journal)}`,
    `doi: ${yamlStr(meta.doi)}`,
    `doc_id: ${meta.docId}`,
    `source_pdf: ${yamlStr(meta.fileName)}`,
    `pages: ${input.length}`,
    `sections: [${[...new Set(sections.map((s) => s.key).filter(Boolean))].join(', ')}]`,
    `converter: ${MD_CONVERTER}`,
    `converter_version: ${MD_VERSION}`,
    `converted_at: ${now.toISOString()}`,
    '---',
    '',
    `# ${title}`,
  ];
  const md = [...head, ...out].join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  return { status: 'ok', md, sections };
}
