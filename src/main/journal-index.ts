// 학술지 등재 확인: 사용자가 가져온 공식 목록(Scopus Source List, WoS Master Journal List, KCI 등재지 목록)을
// ISSN·학술지명으로 맞춰 본다. 무료 API로는 SSCI/SCIE/SCOPUS/KCI 여부를 정확히 알 수 없어서 목록 파일을 쓴다.
import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { INDEX_LABELS, type IndexLabel, type JournalList } from '../shared/types';
import type { Db } from './db';

/** ISSN 비교용: 숫자·X만 8자리 */
export const normIssn = (s: string) => {
  const t = String(s ?? '').toUpperCase().replace(/[^0-9X]/g, '');
  return t.length === 8 ? t : '';
};
/** 학술지명 비교용: 소문자, 기호·공백 제거, 앞의 the 제거 */
export const normTitle = (s: string) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9가-힣]/g, '');

/** CSV 한 줄 나누기 (따옴표 안 쉼표 처리) */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') row.push(cell), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows;
}

async function readTable(path: string): Promise<string[][]> {
  const ext = extname(path).toLowerCase();
  if (ext === '.csv' || ext === '.txt') {
    const buf = await readFile(path);
    let text = buf.toString('utf8');
    if (text.includes('�')) text = new TextDecoder('euc-kr').decode(buf); // 한국 기관 CSV는 EUC-KR인 경우가 많다
    return parseCsv(text.replace(/^﻿/, ''));
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const ws = wb.worksheets[0];
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    const vals = (r.values as unknown[]).slice(1).map((v: any) => (v == null ? '' : typeof v === 'object' ? String(v.text ?? v.result ?? v.richText?.map((t: any) => t.text).join('') ?? '') : String(v)));
    rows.push(vals);
  });
  return rows;
}

/** 머리글 줄과 열 위치 찾기 */
function findColumns(rows: string[][]) {
  for (let h = 0; h < Math.min(rows.length, 15); h++) {
    const head = rows[h].map((c) => c.toLowerCase().trim());
    const issn = head.findIndex((c) => /^(print[- ]?)?issn$|^p-?issn$|^issn\s*\(print\)|^issn$/.test(c) || c === 'issn');
    const eissn = head.findIndex((c) => /e-?issn|electronic issn|issn\s*\(online\)/.test(c));
    const title = head.findIndex((c) => /source title|journal title|^title$|journal name|학술지명|학술지 명|간행물명|저널명/.test(c));
    const kci = head.findIndex((c) => /등재\s*구분|등재\s*여부|등재\s*상태|등재 현황/.test(c));
    const coll = head.findIndex((c) => /web of science core collection|core collection|citation index/.test(c));
    if ((issn >= 0 || eissn >= 0) && title >= 0) return { header: h, issn, eissn, title, kci, coll };
    if (title >= 0 && kci >= 0) return { header: h, issn, eissn, title, kci, coll };
  }
  return null;
}

/** WoS 컬렉션 이름 → 라벨 */
function wosLabel(s: string): IndexLabel | null {
  const t = s.toLowerCase();
  if (/science citation index expanded|scie/.test(t)) return 'SCIE';
  if (/social sciences citation index|ssci/.test(t)) return 'SSCI';
  if (/arts.*humanities|a&hci|ahci/.test(t)) return 'A&HCI';
  if (/emerging sources|esci/.test(t)) return 'ESCI';
  return null;
}

/** 목록 파일 가져오기. label이 'auto'면 파일 안의 등재구분·컬렉션 열로 정한다 */
export async function importJournalList(db: Db, path: string, label: IndexLabel | 'auto'): Promise<JournalList> {
  const rows = await readTable(path);
  const cols = findColumns(rows);
  if (!cols) throw new Error('학술지명과 ISSN(또는 등재구분) 열을 찾지 못했습니다. 공식 목록 파일(xlsx/csv)인지 확인해 주세요.');
  const id = randomUUID();
  const items: Array<[string, string, string]> = [];
  for (const r of rows.slice(cols.header + 1)) {
    const title = normTitle(r[cols.title] ?? '');
    const issns = [cols.issn, cols.eissn].filter((i) => i >= 0).map((i) => normIssn(r[i] ?? '')).filter(Boolean);
    if (!title && !issns.length) continue;
    const labels: IndexLabel[] = [];
    if (cols.kci >= 0) {
      const k = String(r[cols.kci] ?? '');
      if (/후보/.test(k)) labels.push('KCI 등재후보');
      else if (/등재/.test(k)) labels.push('KCI 등재');
    }
    if (cols.coll >= 0) for (const part of String(r[cols.coll] ?? '').split(/[;|,]/)) {
      const l = wosLabel(part);
      if (l) labels.push(l);
    }
    if (!labels.length && label !== 'auto') labels.push(label);
    for (const l of labels) {
      if (issns.length) for (const i of issns) items.push([i, title, l]);
      else items.push(['', title, l]);
    }
  }
  if (!items.length) throw new Error('목록에서 학술지를 읽지 못했습니다. 어떤 목록인지(예: SCOPUS) 골라서 다시 가져와 보세요.');
  const kinds = [...new Set(items.map((x) => x[2]))].join(', ');
  db.run('INSERT INTO journal_lists (id, label, file_name, count, imported_at) VALUES (?, ?, ?, ?, ?)', [id, kinds, basename(path), items.length, new Date().toISOString()]);
  for (const [issn, title, l] of items) db.run('INSERT INTO journal_list_items (list_id, issn, title, label) VALUES (?, ?, ?, ?)', [id, issn, title, l]);
  refreshAllIndexing(db);
  return listJournalLists(db).find((x) => x.id === id)!;
}

export function listJournalLists(db: Db): JournalList[] {
  return db.all<{ id: string; label: string; file_name: string; count: number; imported_at: string }>('SELECT * FROM journal_lists ORDER BY imported_at DESC').map((r) => ({
    id: r.id,
    labels: r.label,
    fileName: r.file_name,
    count: r.count,
    importedAt: r.imported_at,
  }));
}

export function deleteJournalList(db: Db, id: string): void {
  db.run('DELETE FROM journal_list_items WHERE list_id = ?', [id]);
  db.run('DELETE FROM journal_lists WHERE id = ?', [id]);
  refreshAllIndexing(db);
}

/** 목록에서 이 학술지의 등재 라벨 찾기 (ISSN 우선, 없으면 학술지명) */
export function lookupIndexing(db: Db, issns: string[], journal: string, doaj: boolean | null): IndexLabel[] {
  const found = new Set<IndexLabel>();
  const ns = issns.map(normIssn).filter(Boolean);
  if (ns.length) {
    for (const r of db.all<{ label: string }>(`SELECT DISTINCT label FROM journal_list_items WHERE issn IN (${ns.map(() => '?').join(',')})`, ns)) found.add(r.label as IndexLabel);
  }
  const t = normTitle(journal);
  if (!found.size && t.length >= 4) {
    for (const r of db.all<{ label: string }>('SELECT DISTINCT label FROM journal_list_items WHERE title = ?', [t])) found.add(r.label as IndexLabel);
  }
  if (doaj) found.add('DOAJ');
  return INDEX_LABELS.filter((l) => found.has(l));
}

/** 자동 판정 중인 논문들의 등재 정보를 다시 계산 (목록을 가져오거나 지운 뒤) */
export function refreshAllIndexing(db: Db): void {
  for (const p of db.all<{ doc_id: string; issn: string; journal: string; doaj: number | null }>("SELECT doc_id, issn, journal, doaj FROM papers WHERE index_mode = 'auto'")) {
    const labels = lookupIndexing(db, JSON.parse(p.issn || '[]'), p.journal, p.doaj == null ? null : !!p.doaj);
    db.run('UPDATE papers SET indexing = ? WHERE doc_id = ?', [JSON.stringify(labels), p.doc_id]);
  }
}

/** OpenAlex에서 DOAJ 등재 여부 (인터넷 안 되면 null) */
export async function fetchDoaj(issns: string[]): Promise<boolean | null> {
  for (const i of issns.map(normIssn).filter(Boolean)) {
    try {
      const res = await fetch(`https://api.openalex.org/sources/issn:${i.slice(0, 4)}-${i.slice(4)}`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const j = (await res.json()) as { is_in_doaj?: boolean };
      return !!j.is_in_doaj;
    } catch {
      /* 다음 ISSN */
    }
  }
  return null;
}
