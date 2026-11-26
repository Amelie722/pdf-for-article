// Claude 질문 모듈: 지금 읽는 논문 본문을 바탕으로 질문에 답한다 (Anthropic API, 스트리밍, 프롬프트 캐싱).
// API 키는 main에서만 꺼내 쓰고 화면으로 보내지 않는다.
import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { AskErrorAction, AskEvent, AskRequest, Channels, ChatMessage } from '../../shared/types';
import type { Db } from '../db';
import { app } from 'electron';
import { join } from 'node:path';
import { LOGIN_ERROR, checkCliLogin } from '../claude-cli';
import { ClaudeSessions } from '../claude-session';
import { loadApiKey, readSettings } from '../settings-store';
import { fromApiUsage, messageUsage, recordUsage } from '../usage-store';
import type { MainModule } from './types';

const INSTRUCTIONS = `당신은 대학원생이 학술 논문을 읽도록 돕는 연구 조교입니다.
<paper> 안의 글은 사용자가 지금 읽고 있는 논문 본문이며, 각 쪽 앞에 [p.N] 표시가 있습니다.

답변 규칙:
- 한국어로 답합니다.
- 학술 용어·고유 용어는 처음 나올 때 원문을 괄호로 함께 적습니다. 예: 자기지도학습(self-supervised learning)
- 논문 내용을 근거로 말한 문장 끝에는 [1], [2]처럼 근거 번호를 답니다. 같은 근거는 같은 번호를 다시 씁니다.
- 논문에 없는 내용은 일반 지식이라고 밝히고, 확실하지 않으면 모른다고 말합니다.
- 질문에 맞는 길이로 간결하게 답하고, 필요하면 개조식으로 정리합니다.

근거 블록 (프로그램이 읽어 본문에 하이라이트하므로 형식을 정확히 지킵니다):
- 근거 번호를 하나라도 달았다면, 답변 맨 끝에 아래 형식의 블록을 한 번만 붙입니다. 근거 번호가 없으면 블록을 붙이지 않습니다.
- quote는 <paper>에 있는 문장을 글자 그대로 복사합니다. 번역·요약·고쳐 쓰기를 하지 말고, 1~2문장(300자 이내)으로 합니다.
- page는 그 문장이 있는 [p.N]의 N입니다.
- lang은 quote의 언어 코드입니다 (영어 "en", 한국어 "ko" 등).
- ko는 quote의 자연스러운 한국어 번역이며, 학술 용어는 원문을 괄호로 함께 적습니다. quote가 한국어면 ko는 "" 로 둡니다.
- 블록 안은 올바른 JSON 배열이어야 합니다.

\`\`\`citations
[{"id": 1, "page": 3, "quote": "논문 원문 그대로", "ko": "한국어 번역", "lang": "en"}]
\`\`\``;

/** 거절 시 서버에서 다른 모델로 이어 받는 기능을 지원하는 모델 */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

interface ChatRow {
  id: string;
  doc_id: string;
  role: string;
  content: string;
  created_at: string;
}

const toMessage = (r: ChatRow): ChatMessage => ({
  id: r.id,
  docId: r.doc_id,
  role: r.role as ChatMessage['role'],
  content: r.content,
  createdAt: r.created_at,
});

function history(db: Db, docId: string): ChatMessage[] {
  return db
    .all<ChatRow>('SELECT * FROM chat_messages WHERE doc_id = ? ORDER BY created_at, rowid', [docId])
    .map(toMessage)
    .map((m) => (m.role === 'assistant' ? { ...m, usage: messageUsage(db, m.id) } : m));
}

function addMessage(db: Db, docId: string, role: ChatMessage['role'], content: string): ChatMessage {
  const m: ChatMessage = { id: randomUUID(), docId, role, content, createdAt: new Date().toISOString() };
  db.run('INSERT INTO chat_messages (id, doc_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)', [
    m.id,
    m.docId,
    m.role,
    m.content,
    m.createdAt,
  ]);
  return m;
}

/** 사용자 질문을 API로 보낼 글로 (인용이 있으면 앞에 붙인다) */
function questionText(req: AskRequest): string {
  if (!req.quote) return req.question.trim();
  const quoted = req.quote.text.replace(/\s+/g, ' ').trim();
  return `다음 부분에 대한 질문입니다 (p.${req.quote.page}):\n> ${quoted}\n\n${req.question.trim() || '이 부분을 쉽게 설명해 주세요.'}`;
}

/** API 오류를 사용자용 한국어 안내 + 버튼 + 원문으로 */
function errorInfo(err: unknown): { error: string; action?: AskErrorAction; detail?: string } {
  const detail = err instanceof Error ? err.message : String(err);
  const status = err instanceof Anthropic.APIError ? err.status : undefined;
  if (err instanceof Anthropic.BadRequestError && /credit balance/i.test(detail))
    return { error: 'API 크레딧이 부족합니다. Anthropic 콘솔의 Plans & Billing에서 크레딧을 충전한 뒤 다시 질문해 주세요.', action: 'billing', detail };
  if (err instanceof Anthropic.AuthenticationError)
    return { error: 'API 키가 올바르지 않습니다. 설정에서 키를 확인하거나 새로 넣어 주세요.', action: 'settings', detail };
  if (err instanceof Anthropic.PermissionDeniedError)
    return { error: '이 API 키로는 선택한 모델을 쓸 수 없습니다. 설정에서 다른 모델을 골라 보세요.', action: 'settings', detail };
  if (err instanceof Anthropic.NotFoundError)
    return { error: '선택한 모델을 찾을 수 없습니다. 설정에서 다른 모델을 골라 보세요.', action: 'settings', detail };
  if (err instanceof Anthropic.RateLimitError)
    return { error: '요청이 잠시 너무 많습니다. 1분쯤 뒤에 다시 질문해 주세요.', detail };
  if (status === 529 || (err instanceof Anthropic.InternalServerError))
    return { error: 'Claude 서버가 지금 붐비거나 일시적인 문제가 있습니다. 잠시 후 다시 질문해 주세요.', detail };
  if (err instanceof Anthropic.APIConnectionError)
    return { error: '인터넷에 연결할 수 없습니다. 인터넷 연결을 확인한 뒤 다시 질문해 주세요.', detail };
  if (err instanceof Anthropic.BadRequestError) return { error: '요청을 처리하지 못했습니다. 자세한 내용은 아래 "자세히"를 확인해 주세요.', detail };
  return { error: '알 수 없는 오류가 났습니다. 자세한 내용은 아래 "자세히"를 확인해 주세요.', detail };
}

export const askModule: MainModule = {
  id: 'ask',
  setup({ db, handle }) {
    const running = new Map<string, { abort(): void }>();
    // 논문별 Claude Code 세션. 기록은 앱 데이터 폴더 아래 고정 폴더 기준으로 Claude Code가 저장한다.
    const sessions = new ClaudeSessions(join(app.getPath('userData'), 'claude-sessions'));
    app.on('will-quit', () => sessions.close());

    handle(Channels.chatHistory, (_e, docId: string) => history(db, docId));
    handle(Channels.clearChat, (_e, docId: string) => {
      db.run('DELETE FROM chat_messages WHERE doc_id = ?', [docId]);
      // 새 대화로 시작: Claude Code 세션도 버리고 기록 파일을 지운다
      const sid = db.get<{ session_id: string }>('SELECT session_id FROM claude_sessions WHERE doc_id = ?', [docId])?.session_id;
      sessions.closeDoc(docId);
      if (sid) sessions.deleteSessionFile(sid);
      db.run('DELETE FROM claude_sessions WHERE doc_id = ?', [docId]);
    });
    handle(Channels.cancelAsk, (_e, requestId: string) => {
      running.get(requestId)?.abort();
    });

    /** Claude Code(구독)로 답하기. 대화 기록은 한 번에 프롬프트로 넣는다. */
    const runCli = async (send: (ev: AskEvent) => void, req: AskRequest, exe: string, model: string) => {
      // 로그인이 확실히 안 돼 있으면 논문을 보내기 전에 바로 안내한다
      if ((await checkCliLogin(exe)) === 'out')
        return send({ requestId: req.requestId, type: 'error', error: LOGIN_ERROR, action: 'login', detail: 'claude auth status: loggedIn=false' });
      const prior = history(db, req.docId);
      const userText = questionText(req);
      const userMsg = addMessage(db, req.docId, 'user', userText);
      const note = req.truncatedAtPage ? `\n(논문이 길어서 p.${req.truncatedAtPage}까지만 포함했습니다.)` : '';
      const convo = prior.length
        ? `<conversation>\n${prior.map((m) => `${m.role === 'user' ? '사용자' : '조교'}: ${m.content}`).join('\n\n')}\n</conversation>\n\n`
        : '';
      const prompt = `<paper>\n${req.paperText}\n</paper>${note}\n\n${convo}이어서 사용자의 새 질문에 답하세요.\n\n사용자: ${userText}`;
      const prevSession = db.get<{ session_id: string }>('SELECT session_id FROM claude_sessions WHERE doc_id = ?', [req.docId])?.session_id ?? null;
      running.set(req.requestId, { abort: () => sessions.abort() });
      const r = await sessions.ask({
        exe,
        model,
        system: INSTRUCTIONS,
        docId: req.docId,
        sessionId: prevSession,
        firstPrompt: () => prompt,
        followUp: userText,
        onDelta: (text) => send({ requestId: req.requestId, type: 'delta', text }),
      });
      running.delete(req.requestId);
      if (r.sessionId)
        db.run(
          'INSERT INTO claude_sessions (doc_id, session_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(doc_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at',
          [req.docId, r.sessionId, new Date().toISOString()],
        );
      if (r.restarted) console.warn('[ask:cli] 이어 가기에 실패해 새 세션으로 시작했습니다');
      console.log(`[ask:cli] session ${prevSession && !r.restarted ? 'continued' : 'new'} ${r.sessionId}`);
      if (r.aborted) {
        send({ requestId: req.requestId, type: 'done', message: addMessage(db, req.docId, 'assistant', `${r.text}\n\n(답변을 중단했습니다.)`.trim()) });
      } else if (r.error) {
        console.error('[ask:cli]', r.error.detail);
        if (r.text) addMessage(db, req.docId, 'assistant', `${r.text}\n\n(오류로 중간에 끊겼습니다.)`);
        else db.run('DELETE FROM chat_messages WHERE id = ?', [userMsg.id]);
        send({ requestId: req.requestId, type: 'error', ...r.error });
      } else {
        const msg = addMessage(db, req.docId, 'assistant', r.text);
        if (r.usage) {
          msg.usage = fromApiUsage(model, r.usage);
          recordUsage(db, { docId: req.docId, messageId: msg.id, kind: 'ask', model, provider: 'cli', usage: msg.usage });
        }
        send({ requestId: req.requestId, type: 'done', message: msg });
      }
    };

    const run = async (sender: WebContents, req: AskRequest) => {
      const send = (ev: AskEvent) => {
        if (!sender.isDestroyed()) sender.send(Channels.askEvent, ev);
      };
      const settings = readSettings(db);
      if (settings.claudeProvider === 'cli') {
        if (!settings.cliPath)
          return send({ requestId: req.requestId, type: 'error', error: '이 PC에서 Claude Code를 찾지 못했습니다. Claude Code를 설치하거나, 설정에서 연결 방식을 API 키로 바꿔 주세요.', action: 'settings' });
        return runCli(send, req, settings.cliPath, settings.claudeModel);
      }
      const apiKey = loadApiKey(db);
      if (!apiKey) return send({ requestId: req.requestId, type: 'error', error: '설정에서 Anthropic API 키를 먼저 넣어 주세요.', action: 'settings' });
      const { claudeModel } = readSettings(db);

      const prior = history(db, req.docId);
      const userText = questionText(req);
      const userMsg = addMessage(db, req.docId, 'user', userText);

      const note = req.truncatedAtPage ? `\n(논문이 길어서 p.${req.truncatedAtPage}까지만 포함했습니다.)` : '';
      const client = new Anthropic({ apiKey });
      const base = {
        model: claudeModel,
        max_tokens: 64000,
        // 본문 블록까지 캐시해서 같은 논문에 다시 물을 때 비용·시간을 줄인다
        system: [
          { type: 'text' as const, text: INSTRUCTIONS },
          { type: 'text' as const, text: `<paper>\n${req.paperText}\n</paper>${note}`, cache_control: { type: 'ephemeral' as const } },
        ],
        messages: [
          ...prior.map((m) => ({ role: m.role, content: m.content })),
          { role: 'user' as const, content: userText },
        ],
      };
      const stream = FALLBACK_MODELS.has(claudeModel)
        ? client.beta.messages.stream({ ...base, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
        : client.beta.messages.stream(base);
      running.set(req.requestId, stream);

      let text = '';
      try {
        for await (const event of stream) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            text += event.delta.text;
            send({ requestId: req.requestId, type: 'delta', text: event.delta.text });
          }
        }
        const final = await stream.finalMessage();
        if (final.stop_reason === 'refusal') text += '\n\n(Claude가 이 질문에는 답하지 않았습니다.)';
        else if (final.stop_reason === 'max_tokens') text += '\n\n(답변이 길어 중간에 끊겼습니다.)';
        const msg = addMessage(db, req.docId, 'assistant', text);
        msg.usage = fromApiUsage(claudeModel, final.usage);
        recordUsage(db, { docId: req.docId, messageId: msg.id, kind: 'ask', model: claudeModel, provider: 'api', usage: msg.usage });
        send({ requestId: req.requestId, type: 'done', message: msg });
      } catch (err) {
        if (err instanceof Anthropic.APIUserAbortError) {
          const msg = addMessage(db, req.docId, 'assistant', `${text}\n\n(답변을 중단했습니다.)`.trim());
          send({ requestId: req.requestId, type: 'done', message: msg });
        } else {
          console.error('[ask]', err);
          // 답을 전혀 못 받은 질문은 기록에서 빼서, 다시 물을 때 같은 질문이 두 번 쌓이지 않게 한다
          if (text) addMessage(db, req.docId, 'assistant', `${text}\n\n(오류로 중간에 끊겼습니다.)`);
          else db.run('DELETE FROM chat_messages WHERE id = ?', [userMsg.id]);
          send({ requestId: req.requestId, type: 'error', ...errorInfo(err) });
        }
      } finally {
        running.delete(req.requestId);
      }
    };

    // 답변은 ask:event로 흘려보내고, 호출 자체는 바로 끝낸다
    handle(Channels.ask, (e, req: AskRequest) => {
      void run(e.sender, req);
    });
  },
};
