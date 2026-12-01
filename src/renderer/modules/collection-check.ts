// 하루 한 번 중복 점검 (화면): 겹치는 것이 있으면 알리고, 목록 창에서 하나씩 정하게 한다.
// - 계산과 "하루가 지났는지"는 main이 정한다. 저절로 합치거나 지우지 않는다
// - 같은 논문은 합치지 않는다: 파일이 서로 달라 하이라이트 위치를 옮길 수 없다. 라이브러리의 "중복 의심"에서 보고 정하게 한다
import type { CheckCollection, CheckIssue } from '../../shared/types';
import { reasonOf } from '../pdf-copy';
import { appAlert, appChoose, escapeHtml, toast } from '../ui';
import type { RendererContext, RendererModule } from './types';

/** 켠 직후에는 화면을 띄우는 일이 먼저다 */
const FIRST_CHECK_MS = 4000;
/** 앱을 며칠씩 켜 두어도 하루에 한 번 점검하게, 가끔 하루가 지났는지 묻는다 (안 지났으면 main이 아무것도 하지 않는다) */
const ASK_EVERY_MS = 60 * 60 * 1000;

export const collectionCheckModule: RendererModule = {
  id: 'collection-check',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    const dlg = document.getElementById('collcheck-dialog') as HTMLDialogElement;
    const list = dlg.querySelector<HTMLElement>('.cck-list')!;
    let issues: CheckIssue[] = [];
    let closeToast: (() => void) | null = null;

    const collText = (c: CheckCollection) => `<b>${escapeHtml(c.name)}</b> (${c.count}편${c.folder ? ', PC 폴더 연결' : ''})`;
    const render = () => {
      const row = (i: CheckIssue) => {
        const dismiss = '<button type="button" data-cck="dismiss">다시 알리지 않기</button>';
        if (i.kind === 'paper') {
          const why = i.level === 'doi' ? 'DOI가 같아요' : '제목·제1저자·연도가 같아요';
          return `<div class="cck-what">같은 논문 ${i.docs.length}개: ${i.docs.map((d) => `<b>${escapeHtml(d.title)}</b> <small>${escapeHtml(d.fileName)}</small>`).join(' · ')}</div>
            <div class="cck-why">${why}. 파일이 달라 하이라이트를 옮길 수 없으므로 합치지 않아요. 라이브러리에서 보고 정하세요.</div>
            <div class="cck-acts"><button type="button" class="primary" data-cck="show">라이브러리에서 보기</button>${dismiss}</div>`;
        }
        const linked = i.a.folder || i.b.folder;
        const why = `${i.kind === 'name' ? '이름이 같거나 한 글자만 달라요' : '담긴 문서가 80% 이상 같아요'} · 함께 든 문서 ${i.shared}편`;
        return `<div class="cck-what">${collText(i.a)} ↔ ${collText(i.b)}</div>
          <div class="cck-why">${why}${linked ? ' · PC 폴더와 연결된 컬렉션은 합칠 수 없어요' : ''}</div>
          <div class="cck-acts">${linked ? '' : '<button type="button" class="primary" data-cck="merge">합치기…</button>'}${dismiss}</div>`;
      };
      list.innerHTML = issues.length ? issues.map((i, n) => `<li data-n="${n}">${row(i)}</li>`).join('') : '<li class="cck-empty">겹치는 것이 없어요.</li>';
    };

    const open = () => {
      closeToast?.();
      closeToast = null;
      render();
      if (!dlg.open) dlg.showModal();
    };
    /** 하나를 정한 뒤: 합치면 다른 항목도 달라질 수 있으므로 다시 점검한다 */
    const refresh = async () => {
      issues = (await api.runCollectionCheck(true)).issues;
      render();
    };

    const merge = async (a: CheckCollection, b: CheckCollection) => {
      const pick = await appChoose(
        `어느 컬렉션을 남길까요?\n\n· ${a.name} (${a.count}편)\n· ${b.name} (${b.count}편)\n\n다른 쪽의 문서와 하위 컬렉션은 남긴 컬렉션으로 옮기고, 다른 쪽 컬렉션은 지워요. PDF 파일·하이라이트·메모는 지워지지 않아요. 합친 뒤에는 되돌릴 수 없어요.`,
        {
          title: '컬렉션 합치기',
          choices: [
            { value: 'cancel', label: '취소', primary: true },
            { value: 'a', label: `"${a.name}" 남기기` },
            { value: 'b', label: `"${b.name}" 남기기` },
          ],
        },
      );
      if (pick !== 'a' && pick !== 'b') return;
      const [into, from] = pick === 'a' ? [a, b] : [b, a];
      await api.mergeCollections(from.id, into.id);
      bus.emit('library:changed', undefined);
      await refresh();
      toast({ title: '컬렉션을 합쳤어요', text: `"${from.name}"의 문서를 "${into.name}"에 넣었어요.`, kind: 'ok' });
    };

    list.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-cck]');
      const issue = issues[Number(btn?.closest<HTMLElement>('[data-n]')?.dataset.n)];
      if (!btn || !issue) return;
      btn.disabled = true;
      try {
        if (btn.dataset.cck === 'show') {
          dlg.close();
          const settings = document.getElementById('settings-dialog') as HTMLDialogElement;
          if (settings.open) settings.close();
          await ctx.goHome();
          bus.emit('library:select', { collectionId: 'dups' });
        } else if (btn.dataset.cck === 'merge' && issue.kind !== 'paper') await merge(issue.a, issue.b);
        else if (btn.dataset.cck === 'dismiss') {
          if (issue.kind === 'paper') {
            await api.dismissDuplicate(issue.docs.map((d) => d.docId));
            bus.emit('library:changed', undefined);
          } else await api.dismissCollectionCheck(issue.key);
          await refresh();
        }
      } catch (err) {
        void appAlert(reasonOf(err), '처리하지 못했습니다');
      } finally {
        btn.disabled = false;
      }
    });

    const auto = async () => {
      const r = await api.runCollectionCheck(false);
      if (!r.ran || !r.issues.length) return;
      issues = r.issues;
      const papers = issues.filter((i) => i.kind === 'paper').length;
      const colls = issues.length - papers;
      closeToast?.();
      closeToast = toast({
        title: '겹치는 것이 있어요',
        text: [colls ? `비슷한 컬렉션 ${colls}쌍` : '', papers ? `같은 논문으로 보이는 것 ${papers}묶음` : ''].filter(Boolean).join(' · '),
        actions: [{ label: '살펴보기', primary: true, run: () => void refresh().then(open).catch((err) => void appAlert(reasonOf(err), '점검하지 못했습니다')) }],
        timeout: 0, // 하루에 한 번뿐이므로 볼 때까지 남겨 둔다
      });
    };
    const runAuto = () => void auto().catch((err) => console.warn('[collection-check] 점검 실패', err));
    setTimeout(runAuto, FIRST_CHECK_MS);
    setInterval(runAuto, ASK_EVERY_MS);

    document.querySelector('#settings-dialog [data-act=coll-check-now]')!.addEventListener('click', () => {
      refresh()
        .then(open)
        .catch((err) => void appAlert(reasonOf(err), '점검하지 못했습니다'));
    });
  },
};
