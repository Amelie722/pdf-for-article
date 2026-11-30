// 폴더 컬렉션 (화면): 폴더 고르기·확인 창, 연결 끊기, 결과 알림, 들어온 문서를 뒤에서 논문인지 판정하기.
// 왼쪽 목록과 컬렉션 위의 폴더 표시는 library 모듈이 그리고, 눌린 동작은 bus 'folder:action'으로 받는다.
import type { CollectionFolderEvent } from '../../shared/folders';
import { probe } from '../paper-probe';
import { openPdfCopy, reasonOf } from '../pdf-copy';
import { appAlert, appChoose, appConfirm, appConfirmCheck, toast } from '../ui';
import type { RendererContext, RendererModule } from './types';

/** 문서 사이 쉬는 시간 (화면이 부드럽고, 서지를 찾는 곳에 한꺼번에 묻지 않게) */
const DETECT_PAUSE_MS = 1500;

export const foldersModule: RendererModule = {
  id: 'folders',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    // 동작은 모두 눌렀을 때의 컬렉션 ID에 적용한다 (기다리는 사이에 다른 컬렉션을 골라도)
    const find = async (id: string) => (await api.listCollections()).find((c) => c.id === id);

    const link = async (id: string | null) => {
      const coll = id ? await find(id) : undefined;
      if (id && !coll) return;
      const was = coll?.folder;
      const p = await api.pickCollectionFolder(id);
      if (!p) return;
      if (p.problem) return void appAlert(`${p.path}\n\n${p.problem}`, '이 폴더는 연결할 수 없어요');
      const lines = [
        `폴더: ${p.path}`,
        p.total ? `PDF ${p.direct}개(하위 폴더 포함 ${p.total}개)를 넣습니다.` : '지금은 PDF가 없지만, 생기면 저절로 들어와요.',
        '',
        '· PDF를 옮기거나 복사하거나 지우지 않아요.',
        '· 새 PDF는 저절로 들어오고, 없어진 파일은 이 컬렉션에서만 빠져요. 문서와 메모는 라이브러리에 남아요.',
        '· 논문으로 보이면 제목이나 DOI로 인터넷에서 서지를 찾아요.',
        '· 글 파일(.md)은 저절로 만들지 않아요. 서지 창에서 [적용]하면 그 PDF 옆에 생겨요.',
        ...(p.translated ? [`· 이름이 (KO).pdf로 끝나는 번역본 ${p.translated}개는 빼요.`] : []),
        ...(was ? ['· 지금 폴더에서 들어온 문서 중 새로 고른 폴더에 없는 것은 이 컬렉션에서 빠져요.'] : coll ? ['· 이 컬렉션에 이미 있던 문서는 그대로 남아요.'] : []),
        ...p.notes.map((n) => `· ${n}`),
      ];
      const r = await appConfirmCheck(lines.join('\n'), {
        title: coll ? `"${coll.name}" 컬렉션에 폴더 연결` : '폴더로 새 컬렉션 만들기',
        ok: coll ? '연결' : '만들기',
        check: { label: '하위 폴더도 포함', checked: was?.includeSub ?? true },
      });
      if (!r) return;
      const made = await api.linkCollectionFolder(id, p.path, r.checked);
      bus.emit('library:select', { collectionId: made.id });
    };

    const act = async (action: string, id: string | null) => {
      if (action === 'link') return link(id);
      const coll = id ? await find(id) : undefined;
      if (!coll?.folder) return;
      const { path, state, unread } = coll.folder;
      if (action === 'open') await api.openCollectionFolder(coll.id);
      else if (action === 'unread') await appAlert(unread.join('\n'), '읽지 못한 파일');
      else if (action === 'rescan') {
        await api.rescanCollectionFolder(coll.id, false);
      } else if (action === 'empty' && state === 'empty') {
        const msg = `${path}\n\n전에 있던 PDF가 하나도 보이지 않아요. 외장 드라이브나 네트워크 문제라면 취소하고 연결부터 확인해 주세요.\n정말 폴더를 비웠다면 컬렉션에서도 뺄 수 있어요. 문서와 메모는 라이브러리에 남아요.`;
        if (await appConfirm(msg, { title: '폴더가 비어 보여요', ok: '컬렉션에서도 빼기' })) await api.rescanCollectionFolder(coll.id, true);
      } else if (action === 'unlink') {
        const msg = `"${coll.name}"\n${path}\n\n컬렉션과 문서·메모는 그대로 남고, 폴더의 변화만 더 이상 반영하지 않아요.`;
        const ok = await appChoose(msg, {
          title: '폴더 연결을 끊을까요?',
          choices: [
            { value: 'cancel', label: '취소' },
            { value: 'ok', label: '연결 끊기', primary: true },
          ],
        });
        if (ok !== 'ok') return;
        await api.unlinkCollectionFolder(coll.id);
        bus.emit('library:changed', undefined);
      }
    };
    bus.on('folder:action', ({ action, collectionId }) => {
      act(action, collectionId).catch((err) => void appAlert(reasonOf(err), '폴더 컬렉션'));
    });

    // ---- 바뀐 내용 반영·알림 ----
    // 수백 개를 넣는 동안 목록을 너무 자주 다시 읽지 않게 모아서 한다 (다 끝났으면 바로)
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reloadIn = (ms: number) => {
      if (timer && ms > 1000) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        bus.emit('library:changed', undefined);
        void detectAll();
      }, ms);
    };
    const tell = async (e: CollectionFolderEvent) => {
      const r = e.result;
      if (!r || !(r.manual || r.added || r.removed || r.replaced)) return;
      const coll = await find(e.collectionId);
      if (!coll) return;
      const parts: string[] = [];
      if (r.added) parts.push(`새로 들어온 문서 ${r.added}개`);
      if (r.removed) parts.push(`컬렉션에서 빠진 문서 ${r.removed}개 (라이브러리에는 남아 있어요)`);
      if (r.replaced) parts.push(`내용이 바뀐 PDF ${r.replaced}개는 새 문서로 들어왔어요. 예전 문서와 메모는 라이브러리에 남아 있어요`);
      if (e.folder.unread.length) parts.push(`읽지 못한 파일 ${e.folder.unread.length}개`);
      toast({
        title: `"${coll.name}" 폴더를 맞췄어요`,
        text: parts.join(' · ') || '바뀐 것이 없어요.',
        kind: r.replaced || e.folder.unread.length ? 'warn' : 'ok',
        timeout: 8000,
      });
    };
    api.onCollectionFolderEvent((e) => {
      if (e.changed) reloadIn(e.result ? 200 : 3000);
      void tell(e).catch((err) => console.warn('[folders] 알리지 못함', err));
    });

    // ---- 뒤에서 논문인지 판정 (서지 창은 띄우지 않는다. 그 논문을 처음 열 때 한 번 뜬다) ----
    /** 이번에 켠 동안 해 본 문서 (실패한 것을 계속 다시 하지 않게) */
    const tried = new Set<string>();
    let detecting = false;
    const detectAll = async () => {
      if (detecting) return;
      detecting = true;
      let found = 0;
      try {
        for (;;) {
          const id = (await api.undetectedFolderDocs()).find((x) => !tried.has(x));
          if (!id) break;
          tried.add(id);
          try {
            const pdf = await openPdfCopy(api, id);
            try {
              await api.detectPaper(id, await probe(pdf));
            } finally {
              void pdf.destroy();
            }
            if (++found % 10 === 0) bus.emit('library:changed', undefined);
          } catch (err) {
            console.warn('[folders] 논문인지 판정하지 못함', id, err);
          }
          await new Promise((r) => setTimeout(r, DETECT_PAUSE_MS));
        }
      } catch (err) {
        console.warn('[folders] 판정할 문서를 읽지 못함', err);
      } finally {
        detecting = false;
        if (found) bus.emit('library:changed', undefined);
      }
    };
    setTimeout(() => void detectAll(), 8000);
  },
};
