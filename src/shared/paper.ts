// 논문 판정·서지 정리·파일 이름 제안. main과 화면이 함께 쓰는 순수 함수 (파일·네트워크 접근 없음).
import type { Author, PaperProbe } from './types';

const HANGUL = /[가-힣]/;

/** 본문에서 DOI를 찾는다. 끝에 붙은 문장부호는 뺀다. */
export function findDoi(text: string): string {
  const m = text.match(/\b(10\.\d{4,9}\/[^\s"<>]+)/i);
  if (!m) return '';
  return m[1].replace(/[.,;:)\]}>'"]+$/, '');
}

/**
 * 이 논문 자신의 DOI. 참고문헌 목록에 있는 남의 DOI를 잡지 않도록 참고문헌 제목 앞까지만 보고,
 * "doi"·"doi.org"가 붙은 것을 먼저 고른다.
 */
export function findOwnDoi(text: string): string {
  const refAt = text.search(/(^|\n)\s*(\d+\.?\s*)?(references|bibliography|works cited|참\s?고\s?문\s?헌)\s*(\n|$)/i);
  const body = refAt >= 0 ? text.slice(0, refAt) : text;
  const labeled = body.match(/(?:doi\s*[:：]?\s*|doi\.org\/)(10\.\d{4,9}\/[^\s"<>]+)/i);
  if (labeled) return labeled[1].replace(/[.,;:)\]}>'"]+$/, '');
  return findDoi(body);
}

const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9가-힣]+/g, '');

/**
 * 서지의 제목이 PDF 글자에 실제로 있는지. 엉뚱한 논문의 서지를 쓰지 않기 위한 확인.
 * 띄어쓰기·줄바꿈·문장부호를 무시하고 제목이 통째로 있어야 맞음. 다만 줄 끝 하이픈이나 글자 깨짐에 대비해,
 * 긴 제목(20자 이상)은 제목을 네 토막으로 나눠 네 토막이 모두 순서대로 가까이(제목 길이의 1.5배 안) 있으면 맞음.
 * (예전에는 낱말이 85% 있으면 맞다고 봐서, "Too Smart for our Own Good" 같은 남의 책이 낱말만 겹쳐 맞는 것으로 나왔다)
 */
export function titleMatchesText(title: string, text: string): boolean {
  const t = compact(title);
  if (t.length < 4) return false;
  const body = compact(text);
  if (body.includes(t)) return true;
  if (t.length < 20) return false;
  const n = 4;
  const size = Math.ceil(t.length / n);
  const parts = Array.from({ length: n }, (_, i) => t.slice(i * size, (i + 1) * size)).filter((x) => x.length >= 4);
  let from = body.indexOf(parts[0]);
  while (from >= 0) {
    let pos = from + parts[0].length;
    let ok = true;
    for (const part of parts.slice(1)) {
      const at = body.indexOf(part, pos);
      if (at < 0 || at - from > t.length * 1.5) {
        ok = false;
        break;
      }
      pos = at + part.length;
    }
    if (ok) return true;
    from = body.indexOf(parts[0], from + 1);
  }
  return false;
}

/** 본문에 적힌 ISSN (예: "ISSN: 2088-5334") */
export function findIssn(text: string): string[] {
  return [...new Set([...text.matchAll(/\b(?:e-?|p-?|print |online )?issn\s*[:：]?\s*(\d{4}-?\d{3}[\dxX])/gi)].map((m) => m[1].toUpperCase().replace(/^(\d{4})(\d{3}[\dX])$/, '$1-$2')))];
}

/** 논문 앞부분에서 초록·주제어를 잘라 낸다 (컬렉션 추천용). 초록 표시가 없으면 앞부분 일부 */
export function extractAbstract(head: string): { abstract: string; keywords: string } {
  const kw = head.match(/(?:key\s?words?|index terms|주\s?제\s?어|핵심어|키워드)\s*[:：—–-]?\s*([^\n]{3,300})/i);
  const start = head.search(/\babstract\b|초\s?록|요\s?약\s*[:：]/i);
  let abstract = '';
  if (start >= 0) {
    const rest = head.slice(start, start + 4000);
    const end = rest.slice(20).search(/key\s?words?|index terms|주\s?제\s?어|핵심어|키워드|\bintroduction\b|(^|\n)\s*(I\.|1\.?)\s+[A-Z가-힣]|서\s?론/i);
    abstract = end >= 0 ? rest.slice(0, end + 20) : rest.slice(0, 2500);
  }
  if (abstract.replace(/\s/g, '').length < 80) abstract = head.slice(0, 2000);
  return { abstract: abstract.replace(/\s+/g, ' ').trim().slice(0, 2500), keywords: (kw?.[1] ?? '').trim() };
}

/** 한국어 논문인지 (앞부분 글자 가운데 한글 비율) */
export function isKoreanText(text: string): boolean {
  const t = text.slice(0, 5000);
  const ko = (t.match(/[가-힣]/g) ?? []).length;
  const en = (t.match(/[A-Za-z]/g) ?? []).length;
  return ko > 200 && ko > en * 0.5;
}

const NOT_NAMES = new Set(['요약', '초록', '서론', '목차', '결론', '키워드', '주제어', '국문', '영문', '연구', '논문', '교수', '학생', '저자', '교신', '본문', '부록', '참고', '문헌']);

/**
 * 첫 쪽에서 한글 저자 이름 줄을 찾는다. 예: "오수연 * ․ 임다미 * ․ 이가영 ** ․ 이효진 ***" → 4명.
 * Crossref 등은 한국 논문 저자를 영문(로마자)으로만 주는 경우가 많아, 한국어 논문은 PDF에 적힌 한글 이름을 쓴다.
 */
export function koreanAuthorsFromText(head: string): Author[] {
  const lines = head.split('\n').slice(0, 90);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.length > 70) continue;
    const marked = /[*†‡§¶∗⁎¹²³⁴⁵⁶⁷⁸⁹]|\d\)/.test(line);
    const tokens = line
      .replace(/[*†‡§¶∗⁎¹²³⁴⁵⁶⁷⁸⁹⁰()\d]/g, ' ')
      // 구분 기호 중 글꼴에 없는 것은 PDF에서 깨진 글자(\0, � 등)로 나오기도 해서 그것도 구분 기호로 본다
      .split(/[\s,·․ㆍ・･‧∙•、;/\u0000-\u001f�]+/)
      .filter(Boolean);
    if (!tokens.length || tokens.length > 12 || !tokens.every((t) => /^[가-힣]{2,4}$/.test(t) && !NOT_NAMES.has(t))) continue;
    // 저자 줄은 이름 사이에 구분 기호(,·․)나 각주 표시(*, †, 숫자)가 있다. 그냥 띄어 쓴 줄은 본문 문장일 수 있다
    const separated = /[,·․ㆍ・･‧∙•、]/.test(line);
    if (!separated && !marked) continue;
    // 한국 이름은 대부분 세 글자
    if (tokens.filter((t) => t.length === 3).length < tokens.length * 0.6) continue;
    return tokens.map((t) => ({ family: t, given: '' }));
  }
  return [];
}

/** arXiv 번호 (예: arXiv:2301.01234v2) */
export function findArxivId(text: string): string {
  const m = text.match(/arXiv:\s?(\d{4}\.\d{4,5})(v\d+)?/i);
  return m ? m[1] : '';
}

export interface Detection {
  isPaper: boolean;
  score: number;
  doi: string;
  arxivId: string;
}

/**
 * 논문인지 점수로 판정한다. 4점 이상이면 논문.
 * DOI·arXiv 3, 초록 2, 참고문헌 2, 주제어·학술지 표기·서론·쪽수 각 1.
 */
export function detectPaper(p: PaperProbe): Detection {
  const head = p.headText;
  const all = `${p.info.title ?? ''}\n${p.info.subject ?? ''}\n${head}`;
  // 끝쪽(참고문헌)의 DOI는 남의 논문이므로 이 논문의 DOI로 쓰지 않고 "논문다움" 점수에만 쓴다
  const doi = findOwnDoi(all);
  const arxivId = findArxivId(all);
  let score = 0;
  if (doi) score += 3;
  else if (findDoi(p.tailText)) score += 1;
  if (arxivId) score += 3;
  if (/\babstract\b|초\s?록|요\s?약\s*[:：]?/i.test(head)) score += 2;
  if (/\b(references|bibliography|works cited)\b|참\s?고\s?문\s?헌/i.test(p.tailText + head)) score += 2;
  if (/\bkey\s?words?\b|index terms|주\s?제\s?어|핵심어|키워드/i.test(head)) score += 1;
  if (/\bjournal\b|proceedings|conference|\bvol\.|\bvolume\b|\bissn\b|학회|학술지|논문집|연구\s?\d+\s?권/i.test(all)) score += 1;
  if (/\bintroduction\b|서\s?론|들어가며/i.test(head)) score += 1;
  if (p.numPages >= 4 && p.numPages <= 80) score += 1;
  return { isPaper: score >= 4, score, doi, arxivId };
}

/** 쉼표가 있으면 "성, 이름". 한글이면 전체를 성 칸에. 영문은 마지막 단어를 성으로. */
export function parseAuthor(raw: string): Author | null {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (s.includes(',')) {
    const [family, ...rest] = s.split(',');
    return { family: family.trim(), given: rest.join(',').trim() };
  }
  if (HANGUL.test(s)) return { family: s.replace(/\s/g, ''), given: '' };
  const parts = s.split(' ');
  const family = parts.pop()!;
  return { family, given: parts.join(' ') };
}

/** PDF 정보의 Author 칸 ("A; B", "A and B", "A, B") 을 저자 목록으로 */
export function parseAuthorList(raw: string): Author[] {
  if (!raw.trim()) return [];
  const pieces = raw.includes(';') ? raw.split(';') : raw.split(/\s+and\s+|,\s*(?=[^,]+\s)/i);
  return pieces.map(parseAuthor).filter((a): a is Author => !!a);
}

export function formatAuthor(a: Author): string {
  if (!a.given) return a.family;
  return HANGUL.test(a.family + a.given) ? `${a.family}${a.given}` : `${a.family}, ${a.given}`;
}

/** 표에 보이는 저자 표시 ("Kim 외 2명") */
export function shortAuthors(authors: Author[]): string {
  if (!authors.length) return '';
  const first = firstAuthorLabel(authors);
  return authors.length > 1 ? `${first} 외 ${authors.length - 1}명` : first;
}

/** 파일 이름용 제1저자: 영문은 성, 한국 저자는 이름 전체 */
export function firstAuthorLabel(authors: Author[]): string {
  const a = authors[0];
  if (!a) return '';
  if (HANGUL.test(a.family + a.given)) return `${a.family}${a.given}`.replace(/\s/g, '');
  return a.family;
}

const MAX_NAME = 150;

/** Windows에서 못 쓰는 글자를 빼고 공백을 정리한다. */
export function sanitizeFileName(name: string): string {
  let s = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `_${s}`;
  return s;
}

/** 제1저자(연도)_제목.pdf */
export function suggestFileName(meta: { authors: Author[]; year: number | null; title: string }): string {
  const author = firstAuthorLabel(meta.authors) || '저자미상';
  const year = meta.year ? String(meta.year) : '연도미상';
  const prefix = sanitizeFileName(`${author}(${year})_`);
  let title = sanitizeFileName(meta.title || '제목없음');
  const room = MAX_NAME - prefix.length - 4;
  if (title.length > room) title = title.slice(0, room).trim();
  return `${prefix}${title}.pdf`;
}

/** 사용자가 입력한 이름을 안전한 .pdf 이름으로 */
export function normalizePdfName(input: string): string {
  let base = sanitizeFileName(input.replace(/\.pdf$/i, ''));
  if (!base) base = '논문';
  if (base.length > MAX_NAME) base = base.slice(0, MAX_NAME).trim();
  return `${base}.pdf`;
}

/** 제목 후보 다듬기: 너무 짧거나 길면 버린다 */
export function cleanTitle(s: string | undefined): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length < 6 || t.length > 300) return '';
  if (/^(microsoft word|untitled|document\d*)\b/i.test(t) || /\.(docx?|pdf|tex|hwpx?|hml|pptx?|txt|rtf|odt)\b/i.test(t)) return ''; // 원본 파일 이름(예: "08 THESIS-22-042 (81-92).hwp")은 제목이 아니다
  return t;
}

/** 본문 앞부분에서 4자리 연도 (1900~올해+1) 중 가장 먼저 나오는 것 */
export function guessYear(text: string): number | null {
  const now = new Date().getFullYear() + 1;
  for (const m of text.matchAll(/(?:©|\(c\)|copyright|published|received|accepted|\b)(19\d{2}|20\d{2})\b/gi)) {
    const y = Number(m[1]);
    if (y >= 1900 && y <= now) return y;
  }
  return null;
}
