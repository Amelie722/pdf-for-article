// 설정 창: Claude API 키, 모델, 논문 폴더.
import { fmtTokens, fmtUsd } from '../../shared/pricing';
import { AppSettings, CLAUDE_MODELS, CliLoginState, HIGHLIGHT_COLORS, UsageTotal } from '../../shared/types';
import { appAlert, appConfirm, escapeHtml, toast } from '../ui';
import type { RendererContext, RendererModule } from './types';

export const settingsModule: RendererModule = {
  id: 'settings',
  setup(ctx: RendererContext) {
    const { api } = ctx;
    const dlg = document.getElementById('settings-dialog') as HTMLDialogElement;
    const keyInput = dlg.querySelector<HTMLInputElement>('[name=key]')!;
    const modelSel = dlg.querySelector<HTMLSelectElement>('[name=model]')!;
    const statusEl = dlg.querySelector<HTMLElement>('.key-status')!;
    const folderEl = dlg.querySelector<HTMLElement>('.paper-folder-path')!;
    const watchPathEl = dlg.querySelector<HTMLElement>('.watch-path')!;
    const watchBox = dlg.querySelector<HTMLInputElement>('[name=watchEnabled]')!;
    const summaryEl = dlg.querySelector<HTMLElement>('.claude-summary')!;
    const labelsEl = dlg.querySelector<HTMLElement>('.color-labels')!;
    let lastLogin: CliLoginState | 'checking' | 'waiting' = 'checking';
    let current: AppSettings | null = null;
    modelSel.innerHTML = CLAUDE_MODELS.map((m) => `<option value="${m.id}">${escapeHtml(m.label)}</option>`).join('');

    const cliEl = dlg.querySelector<HTMLElement>('.cli-status')!;
    const apiBox = dlg.querySelector<HTMLElement>('.api-box')!;
    const radios = dlg.querySelectorAll<HTMLInputElement>('[name=provider]');
    radios.forEach((r) => r.addEventListener('change', () => r.checked && run(() => api.setClaudeProvider(r.value as 'cli' | 'api'))));

    const loginEl = dlg.querySelector<HTMLElement>('.cli-login')!;
    const loginBtn = dlg.querySelector<HTMLButtonElement>('[data-act=cli-login]')!;
    const showLogin = (state: CliLoginState | 'checking' | 'waiting') => {
      const text = {
        checking: '로그인 상태 확인 중…',
        waiting: '로그인 창을 열었습니다. 브라우저에서 Claude 계정으로 승인한 뒤, 검은 창이 닫힐 때까지 기다려 주세요…',
        in: '✓ 로그인됨 — 질문할 준비가 됐습니다.',
        out: '✕ 로그인 안 됨 (또는 만료) — 오른쪽 버튼을 눌러 로그인해 주세요.',
        unknown: '로그인 상태를 확인하지 못했습니다. 버튼을 눌러 로그인해 보세요.',
      }[state];
      loginEl.textContent = text;
      lastLogin = state;
      if (current) showSummary(current);
      loginEl.className = `cli-login ${state}`;
      loginBtn.disabled = state === 'checking' || state === 'waiting';
      loginBtn.textContent = state === 'in' ? '다시 로그인' : 'Claude 로그인';
    };
    const versionEl = dlg.querySelector<HTMLElement>('.cli-version')!;
    const updateBtn = dlg.querySelector<HTMLButtonElement>('[data-act=cli-update]')!;
    const refreshVersion = async () => {
      versionEl.textContent = '버전 확인 중…';
      const v = await api.cliVersion();
      versionEl.textContent = v ? `Claude Code 버전 ${v}` : '버전을 확인하지 못했습니다.';
    };
    updateBtn.addEventListener('click', async () => {
      updateBtn.disabled = true;
      versionEl.textContent = '업데이트 중… (1~2분 걸릴 수 있습니다)';
      const r = await api.cliUpdate();
      updateBtn.disabled = false;
      versionEl.textContent = r.ok ? `✓ 최신 버전입니다 (${r.version})` : `업데이트하지 못했습니다 (지금 ${r.version || '알 수 없음'}). 잠시 후 다시 눌러 보세요.`;
    });
    const refreshLogin = async () => {
      showLogin('checking');
      showLogin(await api.cliLoginState());
    };
    loginBtn.addEventListener('click', async () => {
      showLogin('waiting');
      showLogin(await api.cliLogin());
    });
    // 질문 패널의 [Claude 로그인] 버튼: 설정을 열고 바로 로그인 시작
    window.addEventListener('app:command', async (e) => {
      if ((e as CustomEvent).detail !== 'cli-login') return;
      await open();
      loginBtn.click();
    });

    const usageBox = dlg.querySelector<HTMLElement>('.usage-box')!;
    const KIND = { ask: '질문', glossary: '용어집', translate: '번역', suggest: '컬렉션 추천', compare: '여러 논문 질문', highlight: '하이라이트 번역', drag: '고른 글 번역', summary: '논문 요약' } as const;
    const renderUsage = async (s: AppSettings) => {
      const u = await api.usageSummary();
      const tok = (t: UsageTotal) => fmtTokens(t.input + t.output + t.cacheRead + t.cacheWrite);
      const row = (label: string, t: UsageTotal) =>
        `<tr><td>${escapeHtml(label)}</td><td>${t.count}</td><td>${tok(t)}</td><td>${fmtUsd(t.costUsd)}</td></tr>`;
      const head = '<tr><th></th><th>횟수</th><th>토큰</th><th>비용(API 기준)</th></tr>';
      usageBox.innerHTML = `
        <p class="hint">${s.claudeProvider === 'cli'
          ? '구독(Claude Code) 사용분은 실제 청구액이 아니라 "API로 했다면" 참고값입니다. 구독의 남은 한도는 <a href="https://claude.ai/settings/usage" target="_blank">claude.ai 설정 › 사용량</a>에서 확인하세요.'
          : 'API 정가로 계산한 추정치입니다. 실제 청구는 Anthropic 콘솔에서 확인하세요.'}</p>
        <table class="usage-table">${head}${row('오늘', u.today)}${row('이번 주', u.week)}${row('이번 달', u.month)}</table>
        ${u.byKind.length ? `<table class="usage-table">${head.replace('<th></th>', '<th>종류</th>')}${u.byKind.map((k) => row(KIND[k.kind] ?? k.kind, k)).join('')}</table>` : ''}
        ${u.byDoc.length ? `<details><summary>논문별 (많이 쓴 순)</summary><table class="usage-table">${head.replace('<th></th>', '<th>논문</th>')}${u.byDoc.map((d) => row(d.title, d)).join('')}</table></details>` : ''}`;
    };

    const wheelBox = dlg.querySelector<HTMLInputElement>('[name=wheelZoom]')!;
    wheelBox.checked = localStorage.getItem('reader.wheelZoom') === '1';
    wheelBox.addEventListener('change', () => localStorage.setItem('reader.wheelZoom', wheelBox.checked ? '1' : '0'));
    const hlBox = dlg.querySelector<HTMLInputElement>('[name=highlightTranslate]')!;
    hlBox.addEventListener('change', () => run(() => api.setPreference('highlightTranslate', hlBox.checked ? '1' : '0')));
    const dragBox = dlg.querySelector<HTMLInputElement>('[name=dragTranslate]')!;
    dragBox.addEventListener('change', () => run(() => api.setPreference('dragTranslate', dragBox.checked ? '1' : '0')));
    const linkBox = dlg.querySelector<HTMLInputElement>('[name=claudeLink]')!;
    linkBox.addEventListener('change', () => run(() => api.setPreference('claudeLink', linkBox.checked ? '1' : '0')));
    dlg.querySelector('[data-act=claude-changes]')!.addEventListener('click', () => window.dispatchEvent(new CustomEvent('app:command', { detail: 'claude-changes' })));
    const sumBox = dlg.querySelector<HTMLInputElement>('[name=autoSummary]')!;
    sumBox.addEventListener('change', () => run(() => api.setPreference('autoSummary', sumBox.checked ? '1' : '0')));
    const checkBox = dlg.querySelector<HTMLInputElement>('[name=collectionCheck]')!;
    checkBox.addEventListener('change', () => run(() => api.setPreference('collectionCheck', checkBox.checked ? '1' : '0')));
    const researchInput = dlg.querySelector<HTMLTextAreaElement>('[name=myResearch]')!;
    dlg.querySelector('[data-act=save-research]')!.addEventListener('click', () => run(() => api.setPreference('myResearch', researchInput.value.trim())));
    const fieldInput = dlg.querySelector<HTMLInputElement>('[name=myField]')!;
    dlg.querySelector('[data-act=save-field]')!.addEventListener('click', () => run(() => api.setMyField(fieldInput.value)));

    // ---- 학술지 등재 목록 ----
    const listsEl = dlg.querySelector<HTMLElement>('.journal-lists')!;
    const renderLists = async () => {
      const lists = await api.listJournalLists();
      listsEl.innerHTML = lists.length
        ? lists
            .map(
              (l) => `<li><b>${escapeHtml(l.labels)}</b> · ${escapeHtml(l.fileName)} · ${l.count.toLocaleString('ko-KR')}개 학술지 · ${new Date(l.importedAt).toLocaleDateString('ko-KR')}
                <button type="button" class="icon" data-del="${l.id}" title="목록 지우기">🗑</button></li>`,
            )
            .join('')
        : '<li class="hint">아직 가져온 목록이 없습니다. (지금은 DOAJ만 자동 확인)</li>';
    };
    dlg.querySelector('[data-act=import-list]')!.addEventListener('click', async () => {
      const label = dlg.querySelector<HTMLSelectElement>('[name=listLabel]')!.value;
      const btn = dlg.querySelector<HTMLButtonElement>('[data-act=import-list]')!;
      btn.disabled = true;
      btn.textContent = '가져오는 중…';
      try {
        const l = await api.importJournalList(label as never);
        if (l) toast({ title: `${l.labels} 목록을 가져왔어요`, text: `학술지 ${l.count.toLocaleString('ko-KR')}개 · 라이브러리의 등재 표시를 다시 확인했습니다.`, kind: 'ok' });
      } catch (err) {
        void appAlert(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err), '가져오지 못했습니다');
      } finally {
        btn.disabled = false;
        btn.textContent = '목록 파일 가져오기…';
        await renderLists();
        ctx.bus.emit('library:changed', undefined);
      }
    });
    listsEl.addEventListener('click', async (e) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>('[data-del]')?.dataset.del;
      if (!id || !(await appConfirm('이 등재 목록을 지울까요? 자동 표시도 다시 계산합니다.', { ok: '지우기', danger: true }))) return;
      await api.deleteJournalList(id);
      await renderLists();
      ctx.bus.emit('library:changed', undefined);
    });

    /** 맨 위 한 줄: 지금 Claude를 쓸 수 있는지 (자세한 것은 '고급'에) */
    const showSummary = (s: AppSettings) => {
      const ok = s.claudeProvider === 'api' ? s.hasApiKey : !!s.cliPath && lastLogin === 'in';
      summaryEl.textContent = ok
        ? `✓ ${s.claudeProvider === 'api' ? 'API 키로' : '내 Claude 구독으로'} 연결돼 있어요. 번역과 질문을 쓸 수 있어요.`
        : s.claudeProvider === 'api'
          ? '✕ API 키가 없어요. 아래 고급에서 키를 넣어 주세요.'
          : !s.cliPath
            ? '✕ 이 PC에서 Claude Code를 찾지 못했어요. claude.com/code 에서 설치해 주세요.'
            : lastLogin === 'checking'
              ? '연결 상태를 확인하는 중…'
              : '✕ 로그인이 필요해요. 오른쪽 아래 버튼을 눌러 주세요.';
      summaryEl.className = `claude-summary ${ok ? 'ok' : lastLogin === 'checking' ? '' : 'bad'}`;
    };

    const show = (s: AppSettings) => {
      current = s;
      showSummary(s);
      watchBox.checked = s.watchEnabled;
      hlBox.checked = s.highlightTranslate;
      dragBox.checked = s.dragTranslate;
      linkBox.checked = s.claudeLink;
      watchPathEl.textContent = s.watchFolder;
      dlg.querySelectorAll<HTMLElement>('.seg').forEach((seg) => {
        const v = (s as unknown as Record<string, string>)[seg.dataset.pref!];
        seg.querySelectorAll<HTMLButtonElement>('button').forEach((b) => b.classList.toggle('active', b.dataset.v === v));
      });
      if (!labelsEl.contains(document.activeElement))
        labelsEl.innerHTML = HIGHLIGHT_COLORS.map(
          (c) => `<label class="color-label-row"><i style="background:${c.color}"></i><input data-color="${c.color}" value="${escapeHtml(s.colorLabels[c.color] ?? c.label)}" maxlength="12" placeholder="${escapeHtml(c.label)}"></label>`,
        ).join('');
      if (document.activeElement !== fieldInput) fieldInput.value = s.myField;
      sumBox.checked = s.autoSummary;
      checkBox.checked = s.collectionCheck;
      if (document.activeElement !== researchInput) researchInput.value = s.myResearch;
      radios.forEach((r) => (r.checked = r.value === s.claudeProvider));
      apiBox.style.opacity = s.claudeProvider === 'api' ? '1' : '.5';
      cliEl.textContent = s.cliPath
        ? `✓ Claude Code를 찾았습니다: ${s.cliPath}`
        : '✕ 이 PC에서 Claude Code를 찾지 못했습니다. claude.com/code 에서 설치하고, 명령 프롬프트에서 claude 를 실행해 로그인해 주세요.';
      cliEl.style.color = s.cliPath ? '#1b5e20' : '#8a1c13';
      statusEl.textContent = s.hasApiKey ? '✓ API 키가 저장돼 있습니다.' : 'API 키가 없습니다. 질문 기능을 쓰려면 키를 넣어 주세요.';
      statusEl.style.color = s.hasApiKey ? '#1b5e20' : '#8a1c13';
      modelSel.value = s.claudeModel;
      folderEl.textContent = s.paperFolder || '아직 정하지 않았습니다 (처음 논문을 옮길 때 고릅니다)';
      window.dispatchEvent(new CustomEvent('app:settings-changed', { detail: s }));
    };

    const open = async () => {
      keyInput.value = '';
      const s = await api.getSettings();
      show(s);
      void renderUsage(s);
      void renderLists();
      if (!dlg.open) dlg.showModal();
      dlg.querySelectorAll<HTMLElement>('.cli-login-row').forEach((r) => (r.hidden = !s.cliPath));
      if (s.cliPath) {
        void refreshLogin();
        void refreshVersion();
      }
    };

    const run = async (fn: () => Promise<AppSettings>) => {
      try {
        show(await fn());
      } catch (err) {
        // 설정 창을 가리지 않게 알림으로 (예: 키 형식이 틀림)
        toast({ title: '처리하지 못했습니다', text: err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err), kind: 'warn' });
      }
    };

    dlg.querySelector('[data-act=save-key]')!.addEventListener('click', () =>
      run(async () => {
        const s = await api.setApiKey(keyInput.value);
        keyInput.value = '';
        return s;
      }),
    );
    dlg.querySelector('[data-act=clear-key]')!.addEventListener('click', () => {
      void appConfirm('저장된 API 키를 삭제할까요?', { ok: '삭제', danger: true }).then((ok) => {
        if (ok) void run(() => api.clearApiKey());
      });
    });
    dlg.querySelector('[data-act=folder]')!.addEventListener('click', () => run(() => api.choosePaperFolder()));
    modelSel.addEventListener('change', () => run(() => api.setClaudeModel(modelSel.value)));
    // ---- 논문 모으기·화면·색의 뜻 ----
    watchBox.addEventListener('change', () => run(() => api.setPreference('watchEnabled', watchBox.checked ? '1' : '0')));
    dlg.querySelector('[data-act=watch-folder]')!.addEventListener('click', () => run(() => api.chooseWatchFolder()));
    dlg.querySelectorAll<HTMLElement>('.seg').forEach((seg) =>
      seg.addEventListener('click', (e) => {
        const v = (e.target as HTMLElement).closest<HTMLElement>('[data-v]')?.dataset.v;
        if (v) void run(() => api.setPreference(seg.dataset.pref as 'theme' | 'textSize', v));
      }),
    );
    labelsEl.addEventListener('change', () => {
      const m: Record<string, string> = {};
      labelsEl.querySelectorAll<HTMLInputElement>('input[data-color]').forEach((i) => (m[i.dataset.color!] = i.value.trim() || i.placeholder));
      void run(() => api.setPreference('colorLabels', JSON.stringify(m)));
    });

    keyInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        (dlg.querySelector('[data-act=save-key]') as HTMLButtonElement).click();
      }
    });

    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'settings') void open();
    });
  },
};
