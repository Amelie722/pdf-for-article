// 설정 모듈: 논문 폴더, Claude 모델, API 키(암호화 저장).
import { CLAUDE_MODELS, Channels } from '../../shared/types';
import { checkCliLogin, cliVersion, findClaudeCli, openCliLogin, updateCli } from '../claude-cli';
import { clearApiKey, readSettings, saveApiKey, setSetting } from '../settings-store';
import { deleteJournalList, importJournalList, listJournalLists } from '../journal-index';
import { dialog } from 'electron';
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

    handle(Channels.setMyField, (_e, field: string) => {
      setSetting(db, 'myField', String(field ?? '').trim());
      return readSettings(db);
    });

    handle(Channels.listJournalLists, () => listJournalLists(db));
    handle(Channels.importJournalList, async (_e, label: string) => {
      const win = getWindow();
      const opts = {
        title: '학술지 등재 목록 파일 선택',
        properties: ['openFile' as const],
        filters: [{ name: '목록 파일', extensions: ['xlsx', 'csv'] }],
      };
      const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (res.canceled || !res.filePaths[0]) return null;
      return importJournalList(db, res.filePaths[0], label as never);
    });
    handle(Channels.deleteJournalList, (_e, id: string) => deleteJournalList(db, id));

    handle(Channels.choosePaperFolder, async () => {
      await choosePaperFolder(db, getWindow());
      return readSettings(db);
    });

    handle(Channels.chooseWatchFolder, async () => {
      const r = await dialog.showOpenDialog({ title: '지켜볼 폴더 (보통 다운로드 폴더)', properties: ['openDirectory'] });
      if (!r.canceled && r.filePaths[0]) setSetting(db, 'watchFolder', r.filePaths[0]);
      return readSettings(db);
    });
    const PREF_KEYS = new Set(['highlightTranslate', 'dragTranslate', 'watchEnabled', 'theme', 'textSize', 'colorLabels', 'onboardingDone', 'claudeLink', 'myResearch', 'autoSummary', 'collectionCheck']);
    handle(Channels.setPreference, (_e, key: string, value: string) => {
      if (!PREF_KEYS.has(key)) throw new Error('알 수 없는 설정');
      setSetting(db, key, String(value).slice(0, 4000));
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
