// Claude 연결: MCP 서버(src/mcp)가 켜져 있는 앱에 일을 부탁하는 통로. 라이브러리를 바꾸는 것은 언제나 앱이다(MCP 서버는 DB에 쓰지 않는다).
// - 설정에서 "Claude에서 이 앱 쓰기"를 켰을 때만 연다(기본 꺼짐). Windows named pipe라 네트워크 포트를 열지 않고, 웹 페이지가 닿을 수 없다.
//   통로 이름과 열쇠는 켤 때마다 새로 만들어 이 사용자의 데이터 폴더에만 적는다.
// - 정해 둔 일(REQUESTS)만, 값을 다시 검사한 뒤에 한다. 파일 위치는 돌려주지 않는다.
// - 바꾼 것은 모두 기록하고 되돌릴 수 있게 한다(change-journal.ts).
// - 사용량이 드는 일은 예상(estimate_*)을 먼저 받은 뒤 그 번호로만 시작한다. 한 번에 맡길 수 있는 양을 정해 둔다.
// - 지우거나 파일을 바꾸는 일은 앱 화면의 확인 창에서 사용자가 눌러야 한다. 논문에 숨은 지시문이 Claude를 거쳐 지우게 하는 일을 막는다.
//   확인 창의 글은 Claude가 준 글이 아니라 라이브러리에 있는 제목으로 만든다.
import { app } from 'electron';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { COLOR_VALUES, hidePaths, LIMITS, LINK_FILE, REQUESTS, type LinkFile, type RequestName, type RequestParams } from '../../mcp/schema';
import type { CompareQuestion, CompareSession } from '../../shared/compare';
import type { TranslationInfo, TranslationJobs } from '../../shared/translation';
import { Channels, type Annotation, type ClaudeChange, type ClaudeChanged, type Collection, type DocumentRecord, type NormRect, type OpenedFile, type RendererTaskResult } from '../../shared/types';
import { ChangeJournal, rowKey, type RowKey } from '../change-journal';
import { heldByFolder } from '../folder-links';
import { notify } from '../notify';
import { RendererTasks } from '../renderer-tasks';
import { onSettingChanged, readSettings } from '../settings-store';
import { running as askingTables } from './compare';
import { ACTIVE_DOC, relocateDocument } from './documents';
import { getCollection } from './library';
import type { MainModule } from './types';

const MAX_REQUEST = 256 * 1024;
const MAX_PDF = 500 * 1024 * 1024;
const ESTIMATE_MS = 15 * 60_000;
/** 확인 창을 이만큼 기다리고, 그 안에 누르지 않으면 하지 않는다 */
const CONFIRM_MS = 10 * 60_000;
/** Claude에게는 이만큼만 기다렸다가 "기다리는 중"이라고 답한다 (check_request로 다시 물을 수 있다) */
const CONFIRM_REPLY_MS = 40_000;
const MAX_CONFIRMS = 3;

type Estimate = { expires: number } & (
  | { kind: 'translation'; docIds: string[]; excludeRefs: boolean }
  | { kind: 'questions'; docIds: string[]; tableId?: string; questions: string[]; title: string }
);
interface Pending {
  status: 'waiting' | 'working' | 'done' | 'declined' | 'failed';
  message: string;
  at: number;
}

export const claudeLinkModule: MainModule = {
  id: 'claude-link',
  setup({ db, handle, call, getWindow }) {
    const journal = new ChangeJournal(db);
    const tasks = new RendererTasks(getWindow);
    handle(Channels.rendererTaskDone, (_e, r: RendererTaskResult) => tasks.report(r));

    // ---- 바뀐 것을 화면에 알리기 ----
    const changed = (change: ClaudeChange | null, docIds: string[]) => {
      const win = getWindow();
      const ev: ClaudeChanged = { change, docIds };
      if (win && !win.isDestroyed()) win.webContents.send(Channels.claudeChangedEvent, ev);
    };
    /** 기록하며 바꾸고, 화면에 알리고, 저장까지 마친다 (바로 이어서 읽어도 바뀐 것이 보이게) */
    const write = async <T>(info: { summary: string; docIds: string[] }, keys: RowKey[], fn: (track: (k: RowKey) => void) => T | Promise<T>) => {
      const { result, change } = await journal.record(info, keys, fn);
      changed(change, info.docIds);
      await db.flush();
      return { result, changed: !!change };
    };
    const logOnly = (summary: string, docIds: string[]) => changed(journal.log({ summary, docIds }), docIds);

    handle(Channels.claudeChanges, () => journal.list());
    handle(Channels.revertClaudeChange, (_e, id: string, redo: boolean) => {
      const why = journal.revert(id, redo);
      if (!why) changed(null, journal.get(id)?.docIds ?? []);
      return why;
    });

    // ---- 문서·컬렉션 찾기 ----
    const titleOf = (docId: string): string => {
      const r = db.get<{ t: string }>(`SELECT COALESCE(NULLIF(p.title, ''), d.file_name) AS t FROM documents d LEFT JOIN papers p ON p.doc_id = d.id WHERE d.id = ? AND d.${ACTIVE_DOC}`, [docId]);
      if (!r) throw new Error('라이브러리에 없는 문서예요. search_library로 다시 찾아 주세요.');
      return r.t;
    };
    const titles = (docIds: string[]): string => {
      const all = docIds.map(titleOf);
      return all.length > 1 ? `"${all[0]}" 외 ${all.length - 1}편` : `"${all[0]}"`;
    };
    const unique = (list: string[] | undefined) => [...new Set(list ?? [])];
    const collectionOf = (id: string): Collection => {
      const c = getCollection(db, id);
      if (!c) throw new Error('없는 컬렉션이에요. list_collections로 다시 찾아 주세요.');
      return c;
    };
    const highlightOf = (id: string): Annotation => {
      const r = db.get<{ doc_id: string }>('SELECT doc_id FROM annotations WHERE id = ?', [id]);
      const a = r && (call(Channels.listAnnotations, r.doc_id) as Annotation[]).find((x) => x.id === id);
      if (!a) throw new Error('없는 하이라이트예요. get_highlights로 다시 찾아 주세요.');
      titleOf(a.docId);
      return a;
    };
    /** 원문·번역본에 함께 만든 짝까지 */
    const withPair = (a: Annotation): RowKey[] =>
      a.linkId ? db.all<{ id: string }>('SELECT id FROM annotations WHERE link_id = ?', [a.linkId]).map((r) => rowKey.annotation(r.id)) : [rowKey.annotation(a.id)];
    const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s);

    // ---- 예상 (사용량이 드는 일) ----
    const estimates = new Map<string, Estimate>();
    const keepEstimate = (e: Omit<Extract<Estimate, { kind: 'translation' }>, 'expires'> | Omit<Extract<Estimate, { kind: 'questions' }>, 'expires'>): string => {
      for (const [id, x] of estimates) if (x.expires < Date.now()) estimates.delete(id);
      const id = randomUUID();
      estimates.set(id, { ...e, expires: Date.now() + ESTIMATE_MS } as Estimate);
      return id;
    };
    /** 한 번만 쓸 수 있다 */
    const takeEstimate = <K extends Estimate['kind']>(id: string, kind: K): Extract<Estimate, { kind: K }> => {
      const e = estimates.get(id);
      if (!e || e.kind !== kind || e.expires < Date.now()) throw new Error('예상을 먼저 받아야 해요. 이미 썼거나 15분이 지난 번호일 수 있어요. 예상을 다시 받아 사용자에게 보여 준 뒤 시작하세요.');
      estimates.delete(id);
      return e as Extract<Estimate, { kind: K }>;
    };
    const costNote = () => (readSettings(db).claudeProvider === 'cli' ? '사용자의 Claude 구독 한도에서 차감돼요. 금액은 API로 했을 때의 참고값이에요.' : '사용자의 API 키로 결제돼요.');
    const queueSize = () => (call(Channels.translationJobs) as TranslationJobs).jobs.length;

    // ---- 앱에서 확인받기 (지우기·파일 바꾸기) ----
    const pending = new Map<string, Pending>();
    let asking: Promise<unknown> = Promise.resolve();
    const view = (id: string) => {
      const p = pending.get(id);
      if (!p) throw new Error('없는 요청이에요.');
      return { request_id: id, status: p.status, message: p.message };
    };
    const askUser = async (title: string, message: string, ok: string, run: () => Promise<string>) => {
      for (const [id, p] of pending) if (p.status !== 'waiting' && p.status !== 'working' && Date.now() - p.at > CONFIRM_MS) pending.delete(id);
      if ([...pending.values()].filter((p) => p.status === 'waiting').length >= MAX_CONFIRMS) throw new Error('앱에서 확인을 기다리는 요청이 많아요. 사용자가 먼저 확인한 뒤에 다시 부탁하세요.');
      const id = randomUUID();
      const p: Pending = { status: 'waiting', message: '앱에 확인 창을 띄웠어요. 사용자가 눌러야 실행돼요. 다른 방법으로 대신 하려고 하지 마세요.', at: Date.now() };
      pending.set(id, p);
      const finish = (status: Pending['status'], text: string) => void Object.assign(p, { status, message: text, at: Date.now() });
      // 확인 창은 한 번에 하나씩
      const turn = asking.catch(() => undefined).then(async () => {
        const win = getWindow();
        if (win && !win.isFocused()) notify('Claude가 확인을 부탁해요', title);
        let yes = false;
        try {
          yes = await tasks.request<boolean>({ kind: 'confirm', title, message, ok, expiresMs: CONFIRM_MS }, CONFIRM_MS + 5000);
        } catch (err) {
          return finish('declined', `확인을 받지 못해 하지 않았어요. ${err instanceof Error ? err.message : ''}`);
        }
        if (!yes) return finish('declined', '사용자가 허락하지 않았거나 시간이 지나 하지 않았어요.');
        p.status = 'working';
        try {
          finish('done', await run());
        } catch (err) {
          finish('failed', hidePaths(err instanceof Error ? err.message : String(err)));
        }
      });
      asking = turn;
      await Promise.race([turn, new Promise((r) => setTimeout(r, CONFIRM_REPLY_MS))]);
      return view(id);
    };

    const confirmed = async (p: RequestParams<'request_confirmed_action'>) => {
      switch (p.action) {
        case 'delete_from_library': {
          const ids = unique(p.document_ids);
          const list = ids.slice(0, 10).map((id) => `· ${short(titleOf(id), 90)}`);
          ids.forEach(titleOf);
          if (ids.length > 10) list.push(`· 외 ${ids.length - 10}편`);
          const msg = `${list.join('\n')}\n\n라이브러리에서 ${ids.length}편을 삭제합니다.${p.trash_files ? '\nPDF 파일(번역본·MD 포함)도 Windows 휴지통으로 보냅니다.' : '\nPDF 파일은 그대로 둡니다.'}`;
          return askUser('라이브러리에서 삭제할까요?', msg, '삭제', async () => {
            const summary = `${titles(ids)} 라이브러리에서 삭제${p.trash_files ? ' (파일은 휴지통으로)' : ''}`;
            const { result } = await write({ summary, docIds: ids }, ids.map(rowKey.document), () => call(Channels.deleteDocuments, ids, { trashFiles: p.trash_files }) as Promise<{ deleted: number; trashed: number; failed: string[] }>);
            return `${result.deleted}편을 삭제했어요. 휴지통으로 보낸 파일 ${result.trashed}개${result.failed.length ? `, 보내지 못한 파일 ${result.failed.length}개` : ''}.`;
          });
        }
        case 'rename_file': {
          const name = titleOf(p.document_id);
          const doc = db.get<{ file_name: string }>('SELECT file_name FROM documents WHERE id = ?', [p.document_id])!;
          return askUser('PDF 파일 이름을 바꿀까요?', `· ${short(name, 90)}\n\n지금 이름: ${doc.file_name}\n바꿀 이름: ${p.new_name.replace(/\.pdf$/i, '')}.pdf`, '이름 바꾸기', async () => {
            titleOf(p.document_id);
            const after = (await call(Channels.renameDocument, p.document_id, p.new_name)) as DocumentRecord;
            await call(Channels.followMarkdown, p.document_id);
            logOnly(`"${short(name)}" 파일 이름을 "${after.fileName}"(으)로 바꿈`, [p.document_id]);
            return `파일 이름을 "${after.fileName}"(으)로 바꿨어요.`;
          });
        }
        case 'move_to_paper_folder': {
          const name = titleOf(p.document_id);
          const { paperFolder } = readSettings(db);
          if (!paperFolder || !existsSync(paperFolder)) throw new Error('논문 폴더를 아직 정하지 않았어요. 사용자가 앱 설정에서 먼저 정해야 해요.');
          return askUser('PDF를 논문 폴더로 옮길까요?', `· ${short(name, 90)}\n\n옮길 곳: ${paperFolder}\n폴더와 연결된 컬렉션에 있는 파일이면 그 컬렉션에서 빠질 수 있습니다.`, '옮기기', async () => {
            titleOf(p.document_id);
            const moved = (await call(Channels.moveToPaperFolder, p.document_id)) as DocumentRecord | null;
            if (!moved) throw new Error('옮기지 않았어요.');
            await call(Channels.followMarkdown, p.document_id);
            logOnly(`"${short(name)}" 파일을 논문 폴더로 옮김`, [p.document_id]);
            return '논문 폴더로 옮겼어요.';
          });
        }
        case 'delete_highlight': {
          const a = highlightOf(p.highlight_id);
          const msg = `· ${short(titleOf(a.docId), 90)} (p.${a.page})\n\n${a.text ? `"${short(a.text, 200)}"` : '쪽에 붙인 메모'}${a.note ? `\n메모: ${short(a.note, 300)}` : ''}`;
          return askUser('이 하이라이트와 메모를 지울까요?', msg, '지우기', async () => {
            const now = highlightOf(p.highlight_id);
            await write({ summary: `"${short(titleOf(a.docId))}" p.${a.page}의 하이라이트를 지움`, docIds: [a.docId] }, withPair(now), () => call(Channels.deleteAnnotation, a.id));
            return '지웠어요. 앱에서 되돌릴 수 있어요.';
          });
        }
        case 'delete_collection': {
          const c = collectionOf(p.collection_id);
          /** 하위 컬렉션까지, 위에서 아래로 (되돌릴 때 이 순서로 다시 만든다) */
          const tree = () => {
            const out = [c.id];
            for (let i = 0; i < out.length; i++) out.push(...db.all<{ id: string }>('SELECT id FROM collections WHERE parent_id = ?', [out[i]]).map((r) => r.id));
            return out;
          };
          const n = tree().length - 1;
          return askUser('컬렉션을 삭제할까요?', `· ${short(c.name, 90)}${n ? `\n하위 컬렉션 ${n}개도 함께 삭제합니다.` : ''}\n\nPDF 파일과 문서, 메모는 지워지지 않습니다.${c.folder ? '\n폴더 연결도 끊어지고, 되돌려도 다시 연결되지 않습니다.' : ''}`, '삭제', async () => {
            collectionOf(c.id);
            const ids = tree();
            const members = ids.flatMap((id) => db.all<{ doc_id: string }>('SELECT doc_id FROM collection_items WHERE collection_id = ?', [id]).map((r) => rowKey.member(id, r.doc_id)));
            await write({ summary: `"${short(c.name)}" 컬렉션을 삭제`, docIds: [] }, [...ids.map(rowKey.collection), ...members], () => call(Channels.deleteCollection, c.id));
            return '컬렉션을 삭제했어요. 앱에서 되돌릴 수 있어요.';
          });
        }
        case 'link_folder': {
          const c = p.collection_id ? collectionOf(p.collection_id) : null;
          return askUser('컬렉션에 PC 폴더를 연결할까요?', `${c ? `· ${short(c.name, 90)}` : '새 컬렉션을 만들어 연결합니다.'}\n\n다음 창에서 폴더를 직접 고르고, 들어갈 PDF를 확인한 뒤 연결합니다.`, '폴더 고르기', async () => {
            await tasks.request({ kind: 'link-folder', collectionId: c?.id ?? null }, 30_000);
            logOnly(c ? `"${short(c.name)}" 컬렉션의 폴더 연결 창을 엶` : '폴더로 새 컬렉션 만들기 창을 엶', []);
            return '앱에 폴더를 고르는 창을 열었어요. 폴더를 고르고 연결하는 것은 사용자가 해요.';
          });
        }
      }
    };

    /** 묻기 전에 논문을 글로 바꾸고 있는 표 */
    const starting = new Set<string>();

    // ---- 부탁받은 일 ----
    const actions: { [N in RequestName]: (p: RequestParams<N>) => unknown } = {
      open_in_app: async ({ document_id, page }) => {
        titleOf(document_id);
        const doc = await relocateDocument(db, document_id);
        if (!doc) throw new Error('PDF 파일을 찾을 수 없어요. 옮겼거나 지웠을 수 있어요.');
        const win = getWindow();
        if (win?.isMinimized()) win.restore();
        win?.focus();
        const { pages } = await tasks.request<{ pages: number }>({ kind: 'open', docId: document_id, path: doc.path, page: page ?? null }, 30_000);
        return { opened: titleOf(document_id), page: page ? Math.min(page, pages) : null, pages };
      },

      add_highlight: async (p) => {
        const title = titleOf(p.document_id);
        const found = await tasks.request<{ count: number; text: string; rects: NormRect[] }>({ kind: 'locate', docId: p.document_id, page: p.page, quote: p.quote, occurrence: p.occurrence ?? null }, 60_000);
        if (!found.count) throw new Error(`p.${p.page}에서 그 글을 찾지 못했어요. find_in_paper로 쪽과 원문을 확인하세요. 번역문이 아니라 PDF의 원문이어야 해요.`);
        if (!found.rects.length) throw new Error(`p.${p.page}에 같은 글이 ${found.count}번 나와요. 더 길게 인용하거나 occurrence(1~${found.count})를 주세요.`);
        titleOf(p.document_id);
        const note = p.note ?? '';
        const { result } = await write({ summary: `"${short(title)}" p.${p.page}에 ${note ? '하이라이트와 메모' : '하이라이트'}를 추가: "${short(found.text, 40)}"`, docIds: [p.document_id] }, [], (track) => {
          const a = call(Channels.addAnnotation, { docId: p.document_id, page: p.page, kind: note ? 'note' : 'highlight', color: COLOR_VALUES[p.color ?? 'yellow'], text: found.text, note, rects: found.rects, side: 'orig', linkId: null }) as Annotation;
          track(rowKey.annotation(a.id));
          return a;
        });
        return { highlight_id: result.id, page: p.page, text: found.text };
      },

      update_highlight: async (p) => {
        const a = highlightOf(p.highlight_id);
        const patch: Record<string, string> = {};
        if (p.color) patch.color = COLOR_VALUES[p.color];
        if (p.note !== undefined) Object.assign(patch, { note: p.note, kind: p.note ? 'note' : 'highlight' });
        const r = await write({ summary: `"${short(titleOf(a.docId))}" p.${a.page}의 ${p.note !== undefined ? '메모' : '하이라이트 색'}를 고침`, docIds: [a.docId] }, withPair(a), () => call(Channels.updateAnnotation, a.id, patch));
        return { highlight_id: a.id, changed: r.changed };
      },

      create_collection: async (p) => {
        const ids = unique(p.document_ids);
        ids.forEach(titleOf);
        if (p.parent_id) collectionOf(p.parent_id);
        const { result } = await write({ summary: `"${p.name}" 컬렉션을 만듦${ids.length ? ` (문서 ${ids.length}편)` : ''}`, docIds: ids }, [], (track) => {
          const c = call(Channels.createCollection, p.name, p.parent_id ?? null) as Collection;
          track(rowKey.collection(c.id));
          if (ids.length) call(Channels.addToCollection, c.id, ids);
          ids.forEach((id) => track(rowKey.member(c.id, id)));
          return c;
        });
        return { collection_id: result.id, name: result.name, documents: ids.length };
      },

      update_collection_members: async (p) => {
        const c = collectionOf(p.collection_id);
        const add = unique(p.add);
        const remove = unique(p.remove).filter((id) => !add.includes(id));
        [...add, ...remove].forEach(titleOf);
        if (c.folder && add.length) throw new Error('PC 폴더와 연결된 컬렉션에는 넣을 수 없어요. PDF를 그 폴더에 넣어야 해요.');
        const held = heldByFolder(db, c.id);
        const kept = remove.filter((id) => held.has(id)).length;
        const r = await write({ summary: `"${short(c.name)}" 컬렉션: ${[add.length && `${add.length}편 넣음`, remove.length - kept && `${remove.length - kept}편 뺌`].filter(Boolean).join(', ') || '바뀐 것 없음'}`, docIds: [...add, ...remove] }, [...add, ...remove].map((id) => rowKey.member(c.id, id)), () => {
          if (add.length) call(Channels.addToCollection, c.id, add);
          if (remove.length) call(Channels.removeFromCollection, c.id, remove);
        });
        return { collection_id: c.id, changed: r.changed, ...(kept ? { not_removed: kept, why: '연결된 폴더에 파일이 있는 문서는 뺄 수 없어요.' } : {}) };
      },

      set_document_flags: async (p) => {
        const ids = unique(p.document_ids);
        const what = [p.starred !== undefined && (p.starred ? '중요 표시' : '중요 표시 끔'), p.read_status && { unread: '안 읽음', reading: '읽는 중', done: '다 읽음' }[p.read_status]].filter(Boolean).join(', ');
        const r = await write({ summary: `${titles(ids)}: ${what}`, docIds: ids }, ids.map(rowKey.document), () => {
          if (p.starred !== undefined) call(Channels.setStarred, ids, p.starred);
          if (p.read_status) call(Channels.setReadStatus, ids, p.read_status === 'unread' ? '' : p.read_status);
        });
        return { documents: ids.length, changed: r.changed };
      },

      update_bibliography: async ({ document_id, ...fields }) => {
        const title = titleOf(document_id);
        const names = { title: '제목', authors: '저자', year: '연도', journal: '학술지', doi: 'DOI' };
        const what = Object.keys(fields).map((k) => names[k as keyof typeof names]).join(', ');
        if (!db.get('SELECT 1 AS x FROM papers WHERE doc_id = ?', [document_id])) throw new Error('아직 논문인지 확인하지 않은 문서예요. 앱에서 한 번 연 뒤에 고칠 수 있어요.');
        // 서지 창의 [적용]은 아니므로 파일 이름·MD는 건드리지 않는다
        const r = await write({ summary: `"${short(title)}"의 서지를 고침 (${what})`, docIds: [document_id] }, [rowKey.paper(document_id)], () => call(Channels.updatePaper, document_id, { ...fields, source: 'user' }));
        return { document_id, changed: r.changed };
      },

      add_document: async ({ file_path }) => {
        // 네트워크 위치(\\서버)와 장치 경로는 열지 않는다 (열기만 해도 로그인 정보가 나갈 수 있다)
        if (!/^[A-Za-z]:[\\/]/.test(file_path) || !isAbsolute(file_path) || file_path.slice(2).includes(':')) throw new Error('이 PC 안의 전체 경로(예: C:\\논문\\a.pdf)만 쓸 수 있어요.');
        const path = resolve(file_path);
        if (extname(path).toLowerCase() !== '.pdf') throw new Error('PDF 파일만 넣을 수 있어요.');
        const s = await stat(path).catch(() => null);
        if (!s?.isFile()) throw new Error('그 위치에 파일이 없어요.');
        if (s.size > MAX_PDF) throw new Error('파일이 너무 커요 (500MB까지).');
        const f = await open(path, 'r');
        try {
          const { buffer, bytesRead } = await f.read(Buffer.alloc(1024), 0, 1024, 0);
          if (!buffer.toString('latin1', 0, bytesRead).includes('%PDF-')) throw new Error('PDF 파일이 아니에요.');
        } finally {
          await f.close();
        }
        const known = new Set(db.all<{ id: string }>(`SELECT id FROM documents WHERE ${ACTIVE_DOC}`).map((r) => r.id));
        const result = (await call(Channels.openPath, path)) as OpenedFile;
        const isNew = !known.has(result.doc.id);
        if (isNew) await write({ summary: `"${result.doc.fileName}"을 라이브러리에 추가`, docIds: [result.doc.id] }, [], (track) => track(rowKey.document(result.doc.id)));
        await db.flush();
        return { document_id: result.doc.id, file_name: result.doc.fileName, already_in_library: !isNew };
      },

      estimate_translation: async ({ document_ids, exclude_references }) => {
        const ids = unique(document_ids);
        const papers = [];
        const ready: string[] = [];
        for (const id of ids) {
          const title = titleOf(id);
          const info = call(Channels.translationInfo, id) as TranslationInfo;
          const lang = db.get<{ lang: string }>('SELECT lang FROM documents WHERE id = ?', [id])?.lang;
          const skip =
            lang === 'ko' ? '한국어 문서' : info.status === 'done' ? '이미 번역본이 있음' : info.job ? '이미 번역을 맡김' : info.status === 'review' ? '사용자가 앱에서 용어집을 확인할 차례' : '';
          if (skip) papers.push({ document_id: id, title, skipped: skip });
          else {
            const e = (await call(Channels.translationEstimate, id, 0)) as { pages: number; minutes: number; usd: number; rough: boolean };
            ready.push(id);
            papers.push({ document_id: id, title, pages: e.pages || null, minutes: e.pages ? e.minutes : null, usd: e.pages ? e.usd : null, rough: e.rough });
          }
        }
        const waiting = queueSize();
        if (waiting + ready.length > LIMITS.queue) throw new Error(`번역은 모두 ${LIMITS.queue}편까지 맡길 수 있어요. 지금 ${waiting}편이 있어요.`);
        if (!ready.length) return { papers, message: '번역할 논문이 없어요.' };
        return {
          estimate_id: keepEstimate({ kind: 'translation', docIds: ready, excludeRefs: exclude_references ?? true }),
          papers,
          already_waiting: waiting,
          cost: costNote(),
          message: '아직 시작하지 않았어요. 이 예상을 사용자에게 보여 주고 허락을 받은 뒤 start_translation을 부르세요. pages가 null이면 쪽 수를 몰라 예상할 수 없는 논문이에요.',
        };
      },

      start_translation: ({ estimate_id }) => {
        const e = takeEstimate(estimate_id, 'translation');
        e.docIds.forEach(titleOf);
        if (queueSize() + e.docIds.length > LIMITS.queue) throw new Error(`번역은 모두 ${LIMITS.queue}편까지 맡길 수 있어요.`);
        call(Channels.queueTranslation, e.docIds, { excludeRefs: e.excludeRefs });
        logOnly(`${titles(e.docIds)} 번역을 맡김`, e.docIds);
        return { queued: e.docIds.length, message: '번역을 맡겼어요. 한 편씩 차례로 하고, 진행은 get_translation_status로 볼 수 있어요.' };
      },

      stop_translation: async ({ document_id }) => {
        const title = titleOf(document_id);
        if (!(call(Channels.translationInfo, document_id) as TranslationInfo).job) return { stopped: false, message: '맡긴 번역이 없어요.' };
        await call(Channels.cancelTranslation, document_id);
        logOnly(`"${short(title)}" 번역을 멈춤`, [document_id]);
        return { stopped: true, message: '멈췄어요. 번역한 쪽은 저장돼 있어요.' };
      },

      get_translation_status: () => {
        const s = call(Channels.translationJobs) as TranslationJobs;
        return { jobs: s.jobs.map((j) => ({ document_id: j.docId, title: j.title, running: j.running, progress: j.text, percent: j.percent })), waiting_for: s.hold ? { reason: s.hold.kind, retry_at: s.hold.retryAt ? new Date(s.hold.retryAt).toISOString() : null } : null };
      },

      estimate_questions: async (p) => {
        const table = p.table_id ? db.get<{ title: string; doc_ids: string }>('SELECT title, doc_ids FROM compare_sessions WHERE id = ?', [p.table_id]) : undefined;
        if (p.table_id && !table) throw new Error('없는 질문 표예요. list_question_tables로 다시 찾아 주세요.');
        const ids = unique(table ? (JSON.parse(table.doc_ids) as string[]) : p.document_ids);
        const names = ids.map(titleOf);
        const cells = ids.length * p.questions.length;
        if (ids.length > LIMITS.questionDocs || cells > LIMITS.cells) throw new Error(`한 번에 문서 ${LIMITS.questionDocs}편, 답 ${LIMITS.cells}칸까지 물을 수 있어요. 지금은 ${ids.length}편, ${cells}칸이에요.`);
        let chars = 0;
        let unknown = 0;
        for (const id of ids) {
          const md = db.get<{ path: string }>("SELECT path FROM markdown WHERE doc_id = ? AND status = 'ok'", [id]);
          const size = md ? ((await stat(md.path).catch(() => null))?.size ?? 0) : 0;
          const pages = db.get<{ n: number }>('SELECT page_count AS n FROM documents WHERE id = ?', [id])?.n ?? 0;
          if (!size && !pages) unknown++;
          chars += (size ? Math.round(size * 0.8) : (pages || 15) * 3000) * p.questions.length;
        }
        const tokens = Math.round(chars / 3);
        return {
          estimate_id: keepEstimate({ kind: 'questions', docIds: ids, tableId: p.table_id, questions: p.questions, title: p.title ?? `Claude가 물은 질문 (${new Date().toLocaleDateString('ko-KR')})` }),
          documents: names,
          questions: p.questions,
          calls: cells,
          about_tokens: tokens,
          about_minutes: Math.max(1, Math.round((cells * 12 + tokens / 2500) / 60)),
          model: readSettings(db).claudeModel,
          cost: costNote(),
          ...(unknown ? { note: `${unknown}편은 길이를 몰라 15쪽으로 어림했어요.` } : {}),
          message: '아직 묻지 않았어요. 이 예상을 사용자에게 보여 주고 허락을 받은 뒤 run_questions를 부르세요. 논문마다 앱의 Claude에게 따로 물어 사용량이 들어요.',
        };
      },

      run_questions: async ({ estimate_id }) => {
        // 한 번에 하나만: 예상을 여러 번 받아 한꺼번에 많이 시작하지 못하게
        if (starting.size || askingTables.size) throw new Error('지금 묻고 있는 질문이 있어요. 끝나거나 멈춘 뒤에 시작하세요.');
        const e = takeEstimate(estimate_id, 'questions');
        e.docIds.forEach(titleOf);
        if (e.tableId) {
          const now = db.get<{ doc_ids: string }>('SELECT doc_ids FROM compare_sessions WHERE id = ?', [e.tableId]);
          if (!now || unique(JSON.parse(now.doc_ids) as string[]).join() !== e.docIds.join()) throw new Error('그 사이에 질문 표가 바뀌었어요. 예상을 다시 받아 주세요.');
        }
        const id = e.tableId ?? (call(Channels.compareCreate, e.docIds, e.title) as CompareSession).id;
        const asked = e.questions.map((q) => (call(Channels.compareAddQuestion, id, q) as CompareQuestion).id);
        // 이번에 허락받은 칸만 묻는다 (표에 남아 있던 다른 빈 칸은 묻지 않는다)
        const cells = asked.flatMap((questionId) => e.docIds.map((docId) => ({ questionId, docId })));
        starting.add(id);
        logOnly(`문서 ${e.docIds.length}편에 질문 ${e.questions.length}개를 물음: "${short(e.questions[0], 40)}"`, e.docIds);
        void (async () => {
          try {
            await tasks.request({ kind: 'markdown', docIds: e.docIds }, 30 * 60_000);
            // 글로 바꾸는 사이에 멈췄으면 묻지 않는다
            if (starting.has(id)) await call(Channels.compareRun, id, cells);
          } catch (err) {
            console.error('[claude] 질문하지 못함', err);
          } finally {
            starting.delete(id);
          }
        })();
        await db.flush();
        return { table_id: id, calls: cells.length, message: '묻기 시작했어요. 답은 get_question_table로 볼 수 있어요. 시간이 걸려요.' };
      },

      stop_questions: ({ table_id }) => {
        const stopped = starting.delete(table_id) || askingTables.has(table_id);
        call(Channels.compareCancel, table_id);
        return { stopped, message: stopped ? '멈췄어요. 이미 받은 답은 남아 있어요.' : '묻고 있는 질문이 없어요.' };
      },

      request_confirmed_action: confirmed,
      check_request: ({ request_id }) => view(request_id),
    };

    const handleRequest = async (name: string, params: unknown): Promise<unknown> => {
      if (!Object.hasOwn(REQUESTS, name)) throw new Error('할 수 없는 일이에요.');
      const parsed = REQUESTS[name as RequestName].safeParse(params ?? {});
      if (!parsed.success) throw new Error(`값이 맞지 않아요: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`.slice(0, 500));
      return (actions[name as RequestName] as (p: unknown) => unknown)(parsed.data);
    };

    // ---- 통로 ----
    const file = join(app.getPath('userData'), LINK_FILE);
    let server: Server | null = null;
    const sockets = new Set<Socket>();
    let ready = false;
    let step: Promise<void> = Promise.resolve();

    const writeLink = (more: Pick<LinkFile, 'enabled'> & Partial<LinkFile>) => {
      const link: LinkFile = { version: 1, launch: { exe: process.execPath, args: app.isPackaged ? [] : [app.getAppPath()], cwd: process.cwd() }, ...more };
      // 앱을 끌 때도 끝까지 써야 하므로(열쇠가 파일에 남지 않게) 기다림 없이 쓴다
      writeFileSync(file, JSON.stringify(link, null, 1), { encoding: 'utf8', mode: 0o600 });
    };
    const stop = async () => {
      const s = server;
      server = null;
      for (const c of sockets) c.destroy();
      sockets.clear();
      if (s) await new Promise<void>((r) => s.close(() => r()));
    };
    const start = async () => {
      await stop();
      const enabled = readSettings(db).claudeLink;
      if (!enabled) return writeLink({ enabled });
      const pipe = `\\\\.\\pipe\\paper-reader-${randomBytes(16).toString('hex')}`;
      const token = randomBytes(32);
      server = createServer((c) => {
        sockets.add(c);
        c.on('close', () => sockets.delete(c));
        c.on('error', () => c.destroy());
        // 5초 안에 부탁을 다 보내지 않으면 끊는다
        const slow = setTimeout(() => c.destroy(), 5000);
        let buf = Buffer.alloc(0);
        let busy = false;
        c.on('data', (chunk: Buffer) => {
          if (busy) return;
          buf = Buffer.concat([buf, chunk]);
          const at = buf.indexOf(10);
          if (at < 0) return void (buf.length > MAX_REQUEST && c.destroy());
          busy = true;
          clearTimeout(slow);
          void (async () => {
            let reply: { ok: true; result: unknown } | { ok: false; error: string };
            try {
              const m = JSON.parse(buf.toString('utf8', 0, at)) as { token?: unknown; name?: unknown; params?: unknown };
              const key = Buffer.from(typeof m.token === 'string' ? m.token : '', 'hex');
              if (key.length !== token.length || !timingSafeEqual(key, token)) return void c.destroy();
              reply = { ok: true, result: (await handleRequest(String(m.name), m.params)) ?? {} };
            } catch (err) {
              reply = { ok: false, error: hidePaths(err instanceof Error ? err.message : String(err)) };
            }
            if (!c.destroyed) c.end(`${JSON.stringify(reply)}\n`);
          })();
        });
      });
      server.maxConnections = 8;
      server.on('error', (err) => console.error('[claude] 통로 오류', err));
      const s = server;
      await new Promise<void>((ok) => s.listen(pipe, ok));
      writeLink({ enabled, pipe, token: token.toString('hex'), pid: process.pid });
    };
    const restart = () => {
      step = step.catch(() => undefined).then(start).catch((err) => console.error('[claude] 통로를 열지 못함', err));
    };
    onSettingChanged((key) => {
      if (key === 'claudeLink' && ready) restart();
    });
    // 화면이 부탁을 받을 준비가 된 뒤에 연다
    handle(Channels.claudeLinkReady, () => {
      if (ready) return;
      ready = true;
      restart();
    });
    // 끄면 통로 정보를 지우고, 켜는 방법만 남긴다
    app.on('will-quit', () => {
      for (const c of sockets) c.destroy();
      server?.close();
      if (!ready) return;
      try {
        writeLink({ enabled: readSettings(db).claudeLink });
      } catch {
        rmSync(file, { force: true });
      }
    });
  },
};
