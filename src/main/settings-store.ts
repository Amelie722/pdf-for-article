// 설정 값 읽기·쓰기 (settings 테이블). 여러 모듈이 함께 쓴다.
import { safeStorage } from 'electron';
import { AppSettings, CLAUDE_MODELS } from '../shared/types';
import { findClaudeCli } from './claude-cli';
import type { Db } from './db';

export function getSetting(db: Db, key: string): string {
  return db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key])?.value ?? '';
}

export function setSetting(db: Db, key: string, value: string): void {
  db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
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
  };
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
