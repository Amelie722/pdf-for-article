// 폴더 컬렉션: 컬렉션에 연결한 PC 폴더를 읽고 지켜보며, 폴더의 PDF와 컬렉션의 내용을 맞춘다.
// - PDF는 읽기만 한다. 옮기거나 복사하거나 지우지 않는다.
// - 빠지는 것은 이 컬렉션에서뿐이다. 문서와 메모·하이라이트는 라이브러리에 남는다.
// - 없어졌다고 확신할 때만 뺀다: 폴더나 하위 폴더를 읽지 못했거나, 한꺼번에 비어 보이면 그대로 둔다.
// - 폴더를 열어 둔 채 지켜보지(fs.watch) 않는다. 그러면 켜 둔 동안 그 위의 폴더 이름을 바꿀 수 없고(Windows), USB를 안전하게 빼기도 어렵다.
//   대신 폴더들의 수정 시각을 몇 초마다 보고, 1분에 한 번은 전부 맞춰 본다(파일 내용만 바뀐 경우, 시각이 안 바뀌는 드라이브·네트워크).
// - collection_folder_files는 "폴더의 어느 파일이 어느 문서인지"의 기록이다. 크기·수정 시각이 같으면 다시 읽지 않고,
//   폴더가 넣은 문서만 빼며(손으로 넣은 문서는 그대로), 라이브러리에서 지운 문서를 저절로 되살리지 않는 기준이 된다.
import { app, dialog, shell } from 'electron';
import { readdir, stat } from 'node:fs/promises';
import { basename, join, parse, resolve } from 'node:path';
import { isInFolder, sameFolder, type CollectionFolderEvent, type FolderPreview } from '../../shared/folders';
import { Channels, type Collection } from '../../shared/types';
import { folderStates, getLink, listLinks, onLinksChanged, setFolderState, toFolder } from '../folder-links';
import { dirsChanged, FolderTooBig, hashPdf, isGone, scanFolder, type Scan, type ScanFile } from '../folder-scan';
import { readSettings } from '../settings-store';
import { ACTIVE_DOC, canMoveRecord, registerFromFolder, relocateDocument } from './documents';
import { createCollection, getCollection } from './library';
import { followPdf } from './markdown';
import type { MainModule } from './types';

/** 쓰고 난 뒤 이만큼 조용하면 다 받아진 것으로 본다 */
const SETTLE_MS = 1500;
/** 폴더에 변화가 있는지, 폴더가 사라지거나 돌아왔는지 보는 간격 */
const POLL_MS = (!app.isPackaged && Number(process.env.PAPER_READER_FOLDER_POLL_MS)) || 5_000;
/** 이만큼 볼 때마다 한 번은 변화가 없어 보여도 전부 맞춰 본다 (약 1분) */
const FULL_EVERY = 12;
/** 이만큼씩 모아서 저장한다 (한 개마다 저장하면 데이터 파일 전체를 매번 쓴다) */
const BATCH = 20;
/** 잠긴 파일을 다시 해 보는 횟수 */
const MAX_TRIES = 5;

interface FileRow {
  key: string;
  rel: string;
  doc_id: string;
  size: number;
  mtime: number;
}

const PROBLEM: Record<string, string> = {
  locked: '다른 프로그램이 쓰고 있어요',
  notpdf: 'PDF가 아니거나 파일이 손상됐어요',
  error: '읽지 못했어요',
};

export const foldersModule: MainModule = {
  id: 'folders',
  setup({ db, handle, getWindow }) {
    const send = (id: string, changed: boolean, result?: CollectionFolderEvent['result']) => {
      const link = getLink(db, id);
      const win = getWindow();
      if (!link || !win || win.isDestroyed()) return;
      const ev: CollectionFolderEvent = { collectionId: id, folder: toFolder(link), changed, result };
      win.webContents.send(Channels.collectionFolderEvent, ev);
    };

    // ---- 맞추기 ----
    /** 잠긴 파일을 몇 번 해 봤는지, PDF가 아니던 파일의 크기·시각 (바뀌지 않았으면 다시 읽지 않는다) */
    const tries = new Map<string, number>();
    const notPdf = new Map<string, string>();
    /** 쓰는 중이거나 잠긴 파일이 있어 조금 뒤 다시 맞출 컬렉션 */
    const retry = new Map<string, NodeJS.Timeout>();
    /** 사용자가 시켰지만 기다리는 파일이 있어 아직 결과를 알리지 않은 컬렉션 (다 읽은 뒤에 한 번 알린다) */
    const owed = new Set<string>();
    /** 마지막으로 읽었을 때의 폴더별 수정 시각 */
    const seen = new Map<string, Map<string, number>>();

    const sync = async (id: string, opts: { manual: boolean; applyEmpty: boolean }) => {
      const link = getLink(db, id);
      if (!link) return;
      /** 읽는 사이에 연결을 끊거나 바꾸거나 컬렉션을 지웠으면 그만둔다 */
      const alive = () => getLink(db, id)?.linked_at === link.linked_at;
      const before = folderStates.get(id)?.state ?? 'waiting';
      clearTimeout(retry.get(id));
      retry.delete(id);
      if (opts.manual) {
        for (const k of [...tries.keys()]) if (k.startsWith(`${id}|`)) tries.delete(k);
        setFolderState(id, { state: 'reading', done: 0, total: 0 });
        send(id, false);
      }

      let scan: Scan;
      try {
        scan = await scanFolder(link.path, !!link.include_sub);
      } catch (err) {
        if (!alive()) return;
        const tooBig = err instanceof FolderTooBig;
        if (!tooBig) console.warn('[folders] 폴더를 읽지 못함', link.path, err);
        setFolderState(id, { state: tooBig ? 'toobig' : 'missing' });
        return send(id, true);
      }
      if (!alive()) return;
      seen.set(id, scan.dirs);
      const rows = new Map(db.all<FileRow>('SELECT key, rel, doc_id, size, mtime FROM collection_folder_files WHERE collection_id = ?', [id]).map((r) => [r.key, r]));
      const tracked = new Set([...rows.values()].map((r) => r.doc_id));
      // 여러 개가 한꺼번에 안 보이면 드라이브·네트워크 문제일 수 있다. 사용자가 확인해야 뺀다
      if (!scan.files.size && rows.size > 1 && !opts.applyEmpty) {
        setFolderState(id, { state: 'empty' });
        return send(id, false);
      }

      const unread: string[] = [];
      let added = 0;
      /** 이름만 바뀐 파일이 아직 쓰는 중이거나 잠겨 있을 수 있으므로, 그런 파일이 있으면 빼는 일은 다음으로 미룬다 */
      let waiting = false;
      /** 파일이 없어진 문서 / 파일의 내용이 바뀌어 자리를 내준 예전 문서 */
      const lost = new Set<string>();
      const replaced = new Set<string>();
      const moved = new Set<string>();

      let batch: Array<{ key: string; file: ScanFile; docId: string }> = [];
      let lastFlush = Date.now();
      /** 모은 것을 저장한다. 그사이 연결이 없어졌으면 false */
      const flush = async (): Promise<boolean> => {
        const list = batch;
        batch = [];
        lastFlush = Date.now();
        const free = new Set<string>();
        for (const { docId } of list) if (await canMoveRecord(db, docId, link.prev_path)) free.add(docId);
        if (!alive()) return false;
        // 여기부터는 기다림 없이 한 번에 저장한다
        for (const { key, file, docId } of list) {
          const r = registerFromFolder(db, docId, join(link.path, file.rel), { move: free.delete(docId), revive: !tracked.has(docId) });
          if (r.moved) moved.add(docId);
          const old = rows.get(key);
          if (old && old.doc_id !== docId) replaced.add(old.doc_id);
          db.run(
            `INSERT INTO collection_folder_files (collection_id, key, rel, doc_id, size, mtime) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(collection_id, key) DO UPDATE SET rel = excluded.rel, doc_id = excluded.doc_id, size = excluded.size, mtime = excluded.mtime`,
            [id, key, file.rel, docId, file.size, file.mtime],
          );
          if (!db.get('SELECT 1 AS x FROM collection_items WHERE collection_id = ? AND doc_id = ?', [id, docId])) {
            db.run('INSERT INTO collection_items (collection_id, doc_id, added_at) VALUES (?, ?, ?)', [id, docId, new Date().toISOString()]);
            if (!r.hidden) added++;
          }
        }
        return true;
      };

      const todo = [...scan.files].filter(([key, f]) => {
        const r = rows.get(key);
        return !r || r.size !== f.size || r.mtime !== f.mtime || r.rel !== f.rel;
      });
      if (todo.length) {
        setFolderState(id, { state: 'reading', done: 0, total: todo.length });
        send(id, false);
      }
      let lastSent = Date.now();
      for (const [i, [key, file]] of todo.entries()) {
        const tag = `${id}|${key}`;
        const sign = `${file.size}|${file.mtime}`;
        const age = Date.now() - file.touched;
        if (age >= 0 && age < SETTLE_MS) waiting = true;
        else if (notPdf.get(tag) === sign) unread.push(`${file.rel}: ${PROBLEM.notpdf}`);
        else {
          const r = await hashPdf(join(link.path, file.rel), file);
          if ('id' in r) {
            tries.delete(tag);
            notPdf.delete(tag);
            batch.push({ key, file, docId: r.id });
          } else if (r.problem === 'changing') waiting = true;
          else if (r.problem === 'locked' && (tries.get(tag) ?? 0) < MAX_TRIES) {
            tries.set(tag, (tries.get(tag) ?? 0) + 1);
            waiting = true;
          } else if (r.problem !== 'gone') {
            if (r.problem === 'notpdf') notPdf.set(tag, sign);
            unread.push(`${file.rel}: ${PROBLEM[r.problem]}`);
          }
        }
        if (!alive()) return;
        const save = batch.length >= BATCH || (batch.length > 0 && Date.now() - lastFlush > 2000);
        if (save && !(await flush())) return;
        if (save || Date.now() - lastSent > 400) {
          lastSent = Date.now();
          setFolderState(id, { done: i + 1 });
          send(id, save);
        }
      }
      if (!(await flush())) return;

      // ---- 없어진 파일 ----
      if (!waiting) {
        const gone: FileRow[] = [];
        for (const r of rows.values()) {
          if (scan.files.has(r.key) || scan.failedDirs.some((d) => r.key.startsWith(d))) continue;
          const outOfScope = !link.include_sub && r.key.includes('\\');
          if (outOfScope || (await isGone(join(link.path, r.rel)))) gone.push(r);
        }
        // 확인하는 사이에 드라이브가 빠졌을 수 있으니, 빼기 직전에 폴더를 다시 읽어 본다
        const there = !gone.length || (await readdir(link.path).then(() => true, () => false));
        if (!alive()) return;
        if (!there) {
          setFolderState(id, { state: 'missing' });
          return send(id, true);
        }
        for (const r of gone) {
          db.run('DELETE FROM collection_folder_files WHERE collection_id = ? AND key = ?', [id, r.key]);
          lost.add(r.doc_id);
        }
      }
      // 같은 내용의 파일이 폴더에 남아 있으면(이름이 바뀜·사본이 있음) 그대로 둔다
      let removed = 0;
      for (const docId of new Set([...lost, ...replaced])) {
        if (db.get('SELECT 1 AS x FROM collection_folder_files WHERE collection_id = ? AND doc_id = ?', [id, docId])) continue;
        db.run('DELETE FROM collection_items WHERE collection_id = ? AND doc_id = ?', [id, docId]);
        if (!replaced.has(docId)) removed++;
      }
      setFolderState(id, { state: 'ok', done: todo.length, total: todo.length, unread });
      if (waiting) retry.set(id, setTimeout(() => request(id), 2000));
      // 기록된 위치의 파일만 없어지고 사본이 남았으면 그 사본으로 위치를 고치고, MD가 있으면 따라간다
      for (const docId of lost) if (await relocateDocument(db, docId).catch(() => null)) moved.add(docId);
      for (const docId of moved) await followPdf(db, docId).catch(() => null);
      if (!alive()) return;
      const changed = !!(added || removed || replaced.size || moved.size) || before !== 'ok';
      let manual = opts.manual || owed.delete(id);
      if (manual && waiting) {
        // 아직 쓰는 중인 파일이 있는데 "바뀐 것이 없어요"라고 하지 않게
        owed.add(id);
        manual = false;
      }
      if (!changed && !todo.length && !manual) return;
      send(id, changed, { added, removed, replaced: replaced.size, manual });
    };

    /** 한 번에 하나씩 차례로 (같은 컬렉션을 거듭 부탁하면 하나로 합친다) */
    const queued = new Map<string, { manual: boolean; applyEmpty: boolean }>();
    let working = false;
    const request = (id: string, o: { manual?: boolean; applyEmpty?: boolean } = {}) => {
      const cur = queued.get(id);
      queued.set(id, { manual: !!(o.manual || cur?.manual), applyEmpty: !!(o.applyEmpty || cur?.applyEmpty) });
      void drain();
    };
    const drain = async () => {
      if (working) return;
      working = true;
      while (queued.size) {
        const [id, o] = [...queued][0];
        queued.delete(id);
        try {
          await sync(id, o);
        } catch (err) {
          console.error('[folders] 맞추지 못함', id, err);
          setFolderState(id, { state: 'error' });
          send(id, true);
        }
      }
      working = false;
    };

    // ---- 지켜보기 ----
    /** 없어진 연결을 정리한다 (연결 끊기·컬렉션 삭제) */
    const prune = () => {
      const ids = new Set(listLinks(db).map((l) => l.collection_id));
      for (const id of new Set([...seen.keys(), ...folderStates.keys(), ...retry.keys(), ...queued.keys()])) {
        if (ids.has(id)) continue;
        seen.delete(id);
        owed.delete(id);
        clearTimeout(retry.get(id));
        retry.delete(id);
        queued.delete(id);
        folderStates.delete(id);
      }
    };
    onLinksChanged(prune);

    let polling = false;
    let round = 0;
    const poll = async () => {
      if (polling) return;
      polling = true;
      const full = ++round % FULL_EVERY === 0;
      for (const l of listLinks(db)) {
        const id = l.collection_id;
        const state = folderStates.get(id)?.state;
        if (!state || state === 'reading' || state === 'toobig') continue;
        const there = await stat(l.path).then((s) => s.isDirectory(), () => false);
        const dirs = seen.get(id);
        // 사라졌거나 돌아왔거나, 폴더에 변화가 있거나, 전부 맞춰 볼 때
        if (there === (state === 'missing') || (there && (full || !dirs || (await dirsChanged(dirs))))) request(id);
      }
      polling = false;
    };
    setInterval(() => void poll(), POLL_MS);
    // 앱으로 돌아올 때도 바로 맞춰 본다 (1분에 한 번까지)
    let lastAll = Date.now();
    const syncAll = () => {
      lastAll = Date.now();
      for (const l of listLinks(db)) request(l.collection_id);
    };
    app.on('browser-window-focus', () => {
      if (Date.now() - lastAll > 60_000) syncAll();
    });
    // 켤 때 한 번 (처음 화면을 방해하지 않게 조금 뒤에)
    setTimeout(syncAll, 2500);

    // ---- 연결·끊기 ----
    const problemOf = (path: string, collectionId: string | null): string => {
      if (sameFolder(parse(path).root, path)) return '드라이브 전체는 연결할 수 없어요. 그 안의 폴더를 골라 주세요.';
      const other = listLinks(db).find((l) => l.collection_id !== collectionId && sameFolder(l.path, path));
      return other ? `이 폴더는 이미 "${getCollection(db, other.collection_id)?.name ?? ''}" 컬렉션에 연결돼 있어요.` : '';
    };

    handle(Channels.pickCollectionFolder, async (_e, collectionId: string | null): Promise<FolderPreview | null> => {
      const win = getWindow();
      const opts = { title: '컬렉션에 연결할 폴더', properties: ['openDirectory' as const], defaultPath: (collectionId && getLink(db, collectionId)?.path) || undefined };
      const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (res.canceled || !res.filePaths[0]) return null;
      const path = resolve(res.filePaths[0]);
      const out: FolderPreview = { path, direct: 0, total: 0, translated: 0, problem: problemOf(path, collectionId), notes: [] };
      if (out.problem) return out;
      try {
        const scan = await scanFolder(path, true);
        out.total = scan.files.size;
        out.direct = [...scan.files.keys()].filter((k) => !k.includes('\\')).length;
        out.translated = scan.translated;
        if (scan.failedDirs.length) out.notes.push(`읽을 수 없는 하위 폴더 ${scan.failedDirs.length}개는 빼고 셌어요.`);
      } catch (err) {
        out.problem =
          err instanceof FolderTooBig
            ? '폴더가 너무 커요 (PDF 3,000개, 하위 폴더 5,000개까지). 더 안쪽의 폴더를 골라 주세요.'
            : '폴더를 읽을 수 없어요. 폴더가 있는지, 열어 볼 수 있는지 확인해 주세요.';
        return out;
      }
      const s = readSettings(db);
      const overlaps = (p: string) => !!p && (sameFolder(p, path) || isInFolder(p, path, true) || isInFolder(path, p, true));
      if (overlaps(s.paperFolder)) out.notes.push('논문 폴더와 겹쳐요. 논문 폴더로 옮긴 논문이 이 폴더 안에 있으면 컬렉션에도 들어와요.');
      if (s.watchEnabled && overlaps(s.watchFolder)) out.notes.push('지켜보는 다운로드 폴더와 겹쳐요. 내려받은 PDF가 이 폴더 안에 있으면 컬렉션에도 들어오고, 폴더 밖으로 옮기면 빠져요.');
      return out;
    });

    handle(Channels.linkCollectionFolder, (_e, collectionId: string | null, rawPath: string, includeSub: boolean): Collection => {
      const path = resolve(rawPath);
      const problem = problemOf(path, collectionId);
      if (problem) throw new Error(problem);
      if (collectionId && !getCollection(db, collectionId)) throw new Error('컬렉션을 찾을 수 없어요.');
      const id = collectionId ?? createCollection(db, basename(path), null).id;
      const old = getLink(db, id);
      const prev = old && !sameFolder(old.path, path) ? old.path : (old?.prev_path ?? '');
      db.run(
        `INSERT INTO collection_folders (collection_id, path, include_sub, linked_at, prev_path) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(collection_id) DO UPDATE SET path = excluded.path, include_sub = excluded.include_sub, linked_at = excluded.linked_at, prev_path = excluded.prev_path`,
        [id, path, includeSub ? 1 : 0, `${new Date().toISOString()}#${Math.random().toString(36).slice(2, 8)}`, prev],
      );
      // 다른 폴더로 바꾸면 이름·크기가 같아도 내용을 다시 확인한다
      if (old && !sameFolder(old.path, path)) db.run('UPDATE collection_folder_files SET size = -1 WHERE collection_id = ?', [id]);
      seen.delete(id);
      setFolderState(id, { state: 'waiting', done: 0, total: 0, unread: [] });
      request(id, { manual: true });
      return getCollection(db, id)!;
    });

    // 파일 기록은 함께 지워진다(CASCADE). 컬렉션과 그 안의 문서는 그대로
    handle(Channels.unlinkCollectionFolder, (_e, id: string) => {
      db.run('DELETE FROM collection_folders WHERE collection_id = ?', [id]);
      prune();
    });

    handle(Channels.rescanCollectionFolder, (_e, id: string, applyEmpty: boolean) => request(id, { manual: true, applyEmpty }));

    handle(Channels.openCollectionFolder, async (_e, id: string) => {
      const link = getLink(db, id);
      if (!link || (await shell.openPath(link.path))) throw new Error('폴더를 열 수 없어요. 폴더가 없어졌거나 드라이브가 연결되지 않았을 수 있어요.');
    });

    // 폴더에서 들어왔지만 아직 논문인지 판정하지 않은 문서 (화면이 뒤에서 하나씩 판정한다)
    handle(Channels.undetectedFolderDocs, (): string[] =>
      db
        .all<{ id: string }>(
          `SELECT DISTINCT d.id FROM collection_folder_files f JOIN documents d ON d.id = f.doc_id LEFT JOIN papers p ON p.doc_id = d.id
            WHERE p.doc_id IS NULL AND d.${ACTIVE_DOC}`,
        )
        .map((r) => r.id),
    );
  },
};
