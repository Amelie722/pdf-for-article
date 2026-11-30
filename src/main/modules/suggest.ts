// 컬렉션 추천: 새 논문의 제목·초록·주제어를 보고, 기존 컬렉션 중 어디에 넣으면 좋을지 Claude가 고른다.
// 빠르고 가벼운 일이라 설정의 모델과 관계없이 Haiku를 쓴다. 사용량은 'suggest'로 기록한다.
import { Channels, type CollectionSuggestion } from '../../shared/types';
import { CompleteError, extractJson, makeCompleter } from '../claude-complete';
import { loadApiKey, readSettings } from '../settings-store';
import { fromApiUsage, recordUsage } from '../usage-store';
import { listLinks } from '../folder-links';
import type { MainModule } from './types';

const MODEL = 'claude-haiku-5-5';
const PER_COLLECTION = 6;

const SYSTEM = `너는 대학원생의 논문 라이브러리 정리를 돕는다.
새 논문의 제목·초록·주제어와 기존 컬렉션(이름과 이미 들어 있는 논문 제목)을 보고, 이 논문을 넣기에 알맞은 컬렉션을 고른다.
- 주제·연구 방법·쓰임새가 실제로 맞는 컬렉션만 고른다. 억지로 고르지 않는다. 많아야 3개, 잘 맞는 순서로.
- 하위 컬렉션이 더 구체적으로 맞으면 상위보다 하위를 고른다.
- 알맞은 기존 컬렉션이 하나도 없으면 picks는 비우고 new에 새 컬렉션 이름(짧은 한국어, 15자 이내)을 제안한다. 고른 것이 있으면 new는 빈 문자열.
- reason은 한국어 한 문장(40자 이내)으로, 왜 맞는지 구체적으로.
JSON만 답한다: {"picks":[{"id":"C1","reason":"..."}],"new":"","newReason":""}`;

export const suggestModule: MainModule = {
  id: 'suggest',
  setup({ db, handle }) {
    handle(Channels.suggestCollections, async (_e, docId: string, info: { title: string; abstract: string; keywords: string }): Promise<CollectionSuggestion> => {
      const empty: CollectionSuggestion = { picks: [], newName: '', newReason: '' };
      const colls = db.all<{ id: string; name: string; parent_id: string | null }>('SELECT id, name, parent_id FROM collections ORDER BY sort, name');
      const byId = new Map(colls.map((c) => [c.id, c]));
      const pathOf = (id: string): string => {
        const names: string[] = [];
        for (let c = byId.get(id), guard = 0; c && guard < 20; c = c.parent_id ? byId.get(c.parent_id) : undefined, guard++) names.unshift(c.name);
        return names.join(' / ');
      };
      const items = db.all<{ collection_id: string; title: string }>(
        `SELECT ci.collection_id, COALESCE(NULLIF(p.title, ''), d.file_name) AS title
           FROM collection_items ci JOIN documents d ON d.id = ci.doc_id LEFT JOIN papers p ON p.doc_id = d.id
          WHERE ci.doc_id != ? AND d.deleted_at IS NULL ORDER BY ci.added_at DESC`,
        [docId],
      );
      const titles = new Map<string, string[]>();
      for (const it of items) {
        const list = titles.get(it.collection_id) ?? [];
        if (list.length < PER_COLLECTION) list.push(it.title.replace(/\.pdf$/i, '').slice(0, 140));
        titles.set(it.collection_id, list);
      }
      // 짧은 번호(C1…)로 보내고 받은 뒤 실제 ID로 바꾼다
      // 폴더 컬렉션은 손으로 넣을 수 없으므로 추천하지 않는다
      const linked = new Set(listLinks(db).map((l) => l.collection_id));
      const short = colls.filter((c) => !linked.has(c.id)).map((c, i) => ({ key: `C${i + 1}`, id: c.id, path: pathOf(c.id) }));
      const collText = short.length
        ? short.map((c) => `[${c.key}] ${c.path}${titles.get(c.id)?.length ? `\n    들어 있는 논문: ${titles.get(c.id)!.join(' | ')}` : '\n    (아직 비어 있음)'}`).join('\n')
        : '(컬렉션이 아직 없음)';
      const prompt = `<paper>\n제목: ${info.title || '(모름)'}\n주제어: ${info.keywords || '(없음)'}\n초록: ${info.abstract.slice(0, 2500)}\n</paper>\n\n<collections>\n${collText}\n</collections>`;

      const s = readSettings(db);
      const settings = { ...s, claudeModel: MODEL };
      try {
        const { text, usage } = await makeCompleter(settings, loadApiKey(db)).run(SYSTEM, prompt);
        if (usage) recordUsage(db, { docId, kind: 'suggest', model: MODEL, provider: s.claudeProvider, usage: fromApiUsage(MODEL, usage) });
        const out = extractJson<{ picks?: Array<{ id: string; reason?: string }>; new?: string; newReason?: string }>(text);
        const seen = new Set<string>();
        const picks = (out.picks ?? [])
          .map((p) => ({ s: short.find((c) => c.key === String(p.id).trim()), reason: String(p.reason ?? '').trim() }))
          .filter((p): p is { s: (typeof short)[number]; reason: string } => !!p.s && !seen.has(p.s.id) && !!seen.add(p.s.id))
          .slice(0, 3)
          .map((p) => ({ collectionId: p.s.id, name: p.s.path, reason: p.reason }));
        return { picks, newName: picks.length ? '' : String(out.new ?? '').trim().slice(0, 30), newReason: String(out.newReason ?? '').trim() };
      } catch (err) {
        console.warn('[suggest] 컬렉션 추천 실패', err);
        return { ...empty, error: err instanceof CompleteError ? err.message : '추천을 받지 못했습니다. 잠시 후 다시 눌러 보세요.' };
      }
    });
  },
};
