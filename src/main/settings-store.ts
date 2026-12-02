// 설정 값 읽기·쓰기 (settings 테이블). 여러 모듈이 함께 쓴다.
import { app, safeStorage } from 'electron';
import { AppSettings, CLAUDE_MODELS, HIGHLIGHT_COLORS, type TextSizePref, type ThemePref } from '../shared/types';
import { findClaudeCli } from './claude-cli';
import type { Db } from './db';

export function getSetting(db: Db, key: string): string {
  return db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key])?.value ?? '';
}

const listeners: Array<(key: string) => void> = [];
/** 설정이 바뀌면 알려 준다 (예: 지켜보는 폴더가 바뀌면 다시 지켜보기) */
export function onSettingChanged(fn: (key: string) => void): void {
  listeners.push(fn);
}

export function setSetting(db: Db, key: string, value: string): void {
  db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
  for (const fn of listeners) fn(key);
}

export function readSettings(db: Db): AppSettings {
  const model = getSetting(db, 'claudeModel');
  return {
    paperFolder: getSetting(db, 'paperFolder'),
    claudeModel: CLAUDE_MODELS.some((m) => m.id === model) ? model : CLAUDE_MODELS[0].id,
    hasApiKey: !!getSetting(db, 'apiKeyEnc'),
    claudeProvider: getSetting(db, 'claudeProvider') === 'api' ? 'api' : 'cli',
    cliPath: findClaudeCli(),
    myField: getSetting(db, 'myField'),
    highlightTranslate: getSetting(db, 'highlightTranslate') !== '0',
    dragTranslate: getSetting(db, 'dragTranslate') !== '0',
    // 자동 시험(임시 데이터 폴더)에서는 실제 다운로드 폴더를 지켜보지 않는다
    watchEnabled: (getSetting(db, 'watchEnabled') || (process.env.PAPER_READER_DATA_DIR ? '0' : '1')) === '1',
    watchFolder: getSetting(db, 'watchFolder') || app.getPath('downloads'),
    theme: (['light', 'dark'].includes(getSetting(db, 'theme')) ? getSetting(db, 'theme') : 'system') as ThemePref,
    textSize: (['small', 'large'].includes(getSetting(db, 'textSize')) ? getSetting(db, 'textSize') : 'normal') as TextSizePref,
    colorLabels: { ...Object.fromEntries(HIGHLIGHT_COLORS.map((c) => [c.color, c.label])), ...safeJson(getSetting(db, 'colorLabels')) },
    onboardingDone: getSetting(db, 'onboardingDone') === '1',
    claudeLink: getSetting(db, 'claudeLink') === '1',
    myResearch: getSetting(db, 'myResearch'),
    autoSummary: getSetting(db, 'autoSummary') !== '0',
    collectionCheck: getSetting(db, 'collectionCheck') !== '0',
  };
}

function safeJson(s: string): Record<string, string> {
  try {
    const v = JSON.parse(s || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** API 키를 Windows 사용자 계정으로 암호화해 저장한다 (safeStorage = DPAPI). */
export function saveApiKey(db: Db, key: string): void {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('이 PC에서는 키를 암호화해 저장할 수 없습니다.');
  setSetting(db, 'apiKeyEnc', safeStorage.encryptString(key).toString('base64'));
}

export function loadApiKey(db: Db): string | null {
  const enc = getSetting(db, 'apiKeyEnc');
  if (!enc) return null;
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'));
  } catch {
    return null;
  }
}

export function clearApiKey(db: Db): void {
  db.run("DELETE FROM settings WHERE key = 'apiKeyEnc'");
}
