// 문서 모듈: PDF 파일 열기, 문서 목록 관리.
import { dialog } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { Channels, DocumentRecord, OpenedFile } from '../../shared/types';
import type { Db } from '../db';
import { readPdf } from '../read-pdf';
import { getSetting } from '../settings-store';
import type { MainModule } from './types';

export interface DocRow {
  id: string;
  path: string;
  file_name: string;
  added_at: string;
  last_opened_at: string;
  starred?: number;
  read_status?: string;
  last_page?: number;
  page_count?: number;
  deleted_at?: string | null;
  lang?: string;
}

/**
 * 라이브러리에 보이는 문서만 고르는 조건. 라이브러리에서 삭제한 문서는 기록(하이라이트·메모·번역)을 남겨 두고 숨기므로,
 * 문서 "목록"을 만드는 모든 곳은 이 조건을 붙인다. (문서 한 건을 ID로 읽는 곳은 붙이지 않는다)
 */
export const ACTIVE_DOC = 'deleted_at IS NULL';

export const toRecord = (r: DocRow): DocumentRecord => ({
  id: r.id,
  path: r.path,
  fileName: r.file_name,
  addedAt: r.added_at,
  lastOpenedAt: r.last_opened_at,
  starred: !!r.starred,
  readStatus: r.read_status === 'reading' || r.read_status === 'done' ? r.read_status : '',
  lastPage: r.last_page ?? 0,
  pageCount: r.page_count ?? 0,
});

/** 문서 한 건. 없으면 오류 */
export function getDocument(db: Db, id: string): DocumentRecord {
  const row = db.get<DocRow>('SELECT * FROM documents WHERE id = ?', [id]);
  if (!row) throw new Error(`문서를 찾을 수 없습니다: ${id}`);
  return toRecord(row);
}

/** 파일 내용이 이 문서(문서 ID = 내용의 SHA-256)와 같은지 */
export async function hasSameContent(path: string, docId: string): Promise<boolean> {
  try {
    return createHash('sha256').update(await readFile(path)).digest('hex') === docId;
  } catch {
    return false;
  }
}

/**
 * 기록된 위치에 파일이 없으면 같은 내용의 파일을 가까운 곳에서 찾아 위치를 고친다.
 * 찾는 곳: 같은 폴더의 번호 없는 이름("이름 (2).pdf" → "이름.pdf"), 논문 폴더의 같은 이름·번호 없는 이름.
 * (논문 폴더로 옮길 때 같은 파일이 이미 있어 "(2)"가 붙은 사본이 생기고, 그 사본을 지우면 기록만 남는 일이 있었다)
 * 내용이 같은 파일만 받아들인다. 찾으면 새 기록, 못 찾으면 null.
 */
export async function relocateDocument(db: Db, docId: string): Promise<DocumentRecord | null> {
  const row = db.get<DocRow>('SELECT * FROM documents WHERE id = ?', [docId]);
  if (!row) return null;
  if (existsSync(row.path)) return toRecord(row);
  const ext = extname(row.path);
  const unnumbered = row.file_name.replace(new RegExp(`\\s\\(\\d+\\)${ext.replace('.', '\\.')}$`, 'i'), ext);
  const folder = getSetting(db, 'paperFolder');
  const candidates = [join(dirname(row.path), unnumbered), ...(folder ? [join(folder, row.file_name), join(folder, unnumbered)] : [])];
  for (const c of candidates) {
    if (c.toLowerCase() === row.path.toLowerCase() || !existsSync(c)) continue;
    if (await hasSameContent(c, docId)) {
      db.run('UPDATE documents SET path = ?, file_name = ? WHERE id = ?', [c, basename(c), docId]);
      return getDocument(db, docId);
    }
  }
  return null;
}

export async function openDocument(db: Db, path: string): Promise<OpenedFile> {
  const buf = await readFile(path);
  const id = createHash('sha256').update(buf).digest('hex');
  const now = new Date().toISOString();
  const existing = db.get<DocRow>('SELECT * FROM documents WHERE id = ?', [id]);
  // 내용이 똑같은 파일이 이미 라이브러리에 있고, 그 파일이 제자리에 그대로 있으면: 새로 저장하지 않고 기존 항목을 연다.
  // (예전에는 항목의 위치를 새 파일로 바꿔 버려서, 다운로드 폴더에 다시 받은 사본이 논문 폴더의 원래 파일을 대신했다)
  // 새로 연 파일은 지우거나 옮기지 않는다. 기존 파일이 없어졌으면(앱 밖에서 옮김) 새 위치로 고친다.
  const samePlace = existing && resolve(existing.path).toLowerCase() === resolve(path).toLowerCase();
  if (existing && !existing.deleted_at && !samePlace && existsSync(existing.path)) {
    db.run('UPDATE documents SET last_opened_at = ? WHERE id = ?', [now, id]);
    const row = db.get<DocRow>('SELECT * FROM documents WHERE id = ?', [id])!;
    return { doc: toRecord(row), data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), alreadyIn: { path: existing.path } };
  }
  if (existing) {
    db.run('UPDATE documents SET path = ?, file_name = ?, last_opened_at = ? WHERE id = ?', [
      path,
      basename(path),
      now,
      id,
    ]);
    // 라이브러리에서 지웠던 PDF를 다시 넣으면: 같은 문서(내용이 같음)이므로 예전 하이라이트·메모·번역·컬렉션과 함께 되살린다
    if (existing.deleted_at) db.run('UPDATE documents SET deleted_at = NULL, added_at = ? WHERE id = ?', [now, id]);
  } else {
    db.run(
      'INSERT INTO documents (id, path, file_name, added_at, last_opened_at) VALUES (?, ?, ?, ?, ?)',
      [id, path, basename(path), now, now],
    );
  }
  const row = db.get<DocRow>('SELECT * FROM documents WHERE id = ?', [id])!;
  return { doc: toRecord(row), data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
}

export const documentsModule: MainModule = {
  id: 'documents',
  setup(ctx) {
    ctx.handle(Channels.openFileDialog, async () => {
      const win = ctx.getWindow();
      const opts = { properties: ['openFile' as const], filters: [{ name: 'PDF', extensions: ['pdf'] }] };
      const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      return res.canceled ? null : res.filePaths[0] ?? null;
    });
    ctx.handle(Channels.openPath, (_e, path: string) => openDocument(ctx.db, path));
    ctx.handle(Channels.readDocument, async (_e, docId: string) => readPdf(((await relocateDocument(ctx.db, docId)) ?? getDocument(ctx.db, docId)).path));
    ctx.handle(Channels.relocateDocument, (_e, docId: string) => relocateDocument(ctx.db, docId));
    // 켤 때 한 번: 파일이 없는 항목은 같은 내용의 파일을 가까운 곳에서 찾아 위치를 고친다 (뒤에서, 화면을 막지 않게)
    setTimeout(() => {
      void (async () => {
        for (const r of ctx.db.all<DocRow>(`SELECT * FROM documents WHERE ${ACTIVE_DOC}`)) {
          if (!existsSync(r.path)) await relocateDocument(ctx.db, r.id).catch(() => null);
        }
      })();
    }, 1500);
    ctx.handle(Channels.setReadingPosition, (_e, docId: string, page: number, pageCount: number) => {
      ctx.db.run(
        `UPDATE documents SET last_page = ?, page_count = ?, read_status = CASE WHEN read_status = '' THEN 'reading' ELSE read_status END WHERE id = ?`,
        [Math.max(0, Math.floor(page)), Math.max(0, Math.floor(pageCount)), docId],
      );
    });
    ctx.handle(Channels.setReadStatus, (_e, docIds: string[], status: string) => {
      const st = status === 'reading' || status === 'done' ? status : '';
      for (const id of docIds) ctx.db.run('UPDATE documents SET read_status = ? WHERE id = ?', [st, id]);
    });
    ctx.handle(Channels.recentDocuments, (_e, limit: number) =>
      ctx.db
        .all<DocRow>(`SELECT * FROM documents WHERE ${ACTIVE_DOC} ORDER BY last_opened_at DESC LIMIT ?`, [limit])
        .map(toRecord),
    );
  },
};
