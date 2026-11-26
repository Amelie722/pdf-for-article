// 설정 모듈: 논문 폴더, Claude 모델, API 키(암호화 저장).
import { CLAUDE_MODELS, Channels } from '../../shared/types';
import { checkCliLogin, cliVersion, findClaudeCli, openCliLogin, updateCli } from '../claude-cli';
import { clearApiKey, readSettings, saveApiKey, setSetting } from '../settings-store';
import { choosePaperFolder } from './paper';
import type { MainModule } from './types';

export const settingsModule: MainModule = {
  id: 'settings',
  setup({ db, handle, getWindow }) {
    handle(Channels.getSettings, () => readSettings(db));

    handle(Channels.setClaudeModel, (_e, model: string) => {
      if (CLAUDE_MODELS.some((m) => m.id === model)) setSetting(db, 'claudeModel', model);
      return readSettings(db);
    });

    handle(Channels.setClaudeProvider, (_e, provider: string) => {
      setSetting(db, 'claudeProvider', provider === 'api' ? 'api' : 'cli');
      return readSettings(db);
    });

    handle(Channels.cliVersion, () => cliVersion(findClaudeCli()));
    handle(Channels.cliUpdate, async () => {
      const exe = findClaudeCli();
      if (!exe) return { ok: false, version: '', detail: 'Claude Code를 찾지 못했습니다.' };
      const r = await updateCli(exe);
      const version = await cliVersion(exe);
      if (!r.ok) console.error('[cli-update]', r.output);
      return { ok: r.ok, version, detail: r.ok ? undefined : r.output };
    });
    handle(Channels.cliLoginState, () => checkCliLogin(findClaudeCli()));
    handle(Channels.cliLogin, async () => {
      const exe = findClaudeCli();
      if (!exe) return 'unknown';
      await openCliLogin(exe);
      return checkCliLogin(exe);
    });

    handle(Channels.choosePaperFolder, async () => {
      await choosePaperFolder(db, getWindow());
      return readSettings(db);
    });

    handle(Channels.setApiKey, (_e, key: string) => {
      const k = key.trim();
      if (!k.startsWith('sk-ant-')) throw new Error('Anthropic API 키는 sk-ant- 로 시작합니다.');
      saveApiKey(db, k);
      return readSettings(db);
    });

    handle(Channels.clearApiKey, () => {
      clearApiKey(db);
      return readSettings(db);
    });
  },
};
