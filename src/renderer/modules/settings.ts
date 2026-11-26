// 설정 창: Claude API 키, 모델, 논문 폴더.
import { AppSettings, CLAUDE_MODELS } from '../../shared/types';
import { escapeHtml } from '../ui';
import type { RendererContext, RendererModule } from './types';

export const settingsModule: RendererModule = {
  id: 'settings',
  setup(ctx: RendererContext) {
    const { api } = ctx;
    const dlg = document.getElementById('settings-dialog') as HTMLDialogElement;
    const keyInput = dlg.querySelector<HTMLInputElement>('[name=key]')!;
    const modelSel = dlg.querySelector<HTMLSelectElement>('[name=model]')!;
    const statusEl = dlg.querySelector<HTMLElement>('.key-status')!;
    const folderEl = dlg.querySelector<HTMLElement>('.folder-path')!;
    modelSel.innerHTML = CLAUDE_MODELS.map((m) => `<option value="${m.id}">${escapeHtml(m.label)}</option>`).join('');

    const cliEl = dlg.querySelector<HTMLElement>('.cli-status')!;
    const apiBox = dlg.querySelector<HTMLElement>('.api-box')!;
    const radios = dlg.querySelectorAll<HTMLInputElement>('[name=provider]');
    radios.forEach((r) => r.addEventListener('change', () => r.checked && run(() => api.setClaudeProvider(r.value as 'cli' | 'api'))));

    const show = (s: AppSettings) => {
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
      show(await api.getSettings());
      dlg.showModal();
    };

    const run = async (fn: () => Promise<AppSettings>) => {
      try {
        show(await fn());
      } catch (err) {
        alert(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err));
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
      if (confirm('저장된 API 키를 삭제할까요?')) void run(() => api.clearApiKey());
    });
    dlg.querySelector('[data-act=folder]')!.addEventListener('click', () => run(() => api.choosePaperFolder()));
    modelSel.addEventListener('change', () => run(() => api.setClaudeModel(modelSel.value)));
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
