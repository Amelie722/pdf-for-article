// Claude 질문 패널: 지금 읽는 논문에 대해 묻고 답을 받는다. 선택한 문장을 인용해 물을 수도 있다.
import { fmtTokens, fmtUsd } from '../../shared/pricing';
import { AppSettings, AskEvent, CLAUDE_MODELS, ChatMessage, TokenUsage } from '../../shared/types';
import { Citation, parseAnswer, renderAnswer } from '../citations';
import { openPdfCopy, reasonOf } from '../pdf-copy';
import { fullText } from '../pdftext';
import { appConfirm, el, escapeHtml, showSidebarTab, toast } from '../ui';
import type { RendererContext, RendererModule } from './types';

const BILLING_URL = 'https://console.anthropic.com/settings/billing';

export const askModule: RendererModule = {
  id: 'ask',
  setup(ctx: RendererContext) {
    const { api, bus, viewer } = ctx;
    const logEl = document.getElementById('ask-log')!;
    const form = document.getElementById('ask-form') as HTMLFormElement;
    const input = form.querySelector('textarea')!;
    const sendBtn = form.querySelector<HTMLButtonElement>('[type=submit]')!;
    const stopBtn = form.querySelector<HTMLButtonElement>('[data-act=stop]')!;
    const modelEl = form.querySelector<HTMLElement>('.ask-model')!;
    const quoteBox = document.getElementById('ask-quote')!;

    let settings: AppSettings | null = null;
    let quote: { text: string; page: number } | null = null;
    /** 답을 기다리는 질문. 다른 논문을 열어도 계속되므로 어느 논문의 것인지 함께 둔다 */
    let running: { requestId: string; docId: string; fileName: string; bubble: HTMLElement; text: string } | null = null;
    const textCache = new Map<string, Promise<{ text: string; truncatedAtPage?: number }>>();

    const ready = () => !!settings && (settings.claudeProvider === 'cli' ? !!settings.cliPath : settings.hasApiKey);
    const refreshSettings = async () => {
      settings = await api.getSettings();
      const model = CLAUDE_MODELS.find((m) => m.id === settings!.claudeModel)?.label.replace(/\s*\(.*\)$/, '') ?? '';
      modelEl.textContent = `${model} · ${settings.claudeProvider === 'cli' ? '구독' : 'API'}`;
    };
    window.addEventListener('app:settings-changed', (e) => {
      settings = (e as CustomEvent<AppSettings>).detail;
      void refreshSettings().then(render);
    });

    let messages: ChatMessage[] = [];

    /** 답변 말풍선별 근거 목록 (칩을 누르면 찾아 쓴다) */
    const cites = new WeakMap<HTMLElement, Citation[]>();
    const usageEl = document.getElementById('ask-usage')!;
    const costLabel = (usd: number) => (settings?.claudeProvider === 'cli' ? `API였다면 약 ${fmtUsd(usd)}` : `약 ${fmtUsd(usd)}`);
    const usageLine = (u: TokenUsage) =>
      `입력 ${fmtTokens(u.input)} · 출력 ${fmtTokens(u.output)} · 캐시 ${fmtTokens(u.cacheRead + u.cacheWrite)} 토큰 · ${costLabel(u.costUsd)}`;
    const refreshDocUsage = async () => {
      const doc = ctx.currentDoc();
      if (!doc) return void (usageEl.hidden = true);
      const t = await api.docUsage(doc.id);
      if (ctx.currentDoc()?.id !== doc.id) return;
      usageEl.hidden = !t.count;
      usageEl.textContent = `이 논문 누적: 질문 ${t.count}회 · 토큰 ${fmtTokens(t.input + t.output + t.cacheRead + t.cacheWrite)} · ${costLabel(t.costUsd)}`;
      usageEl.title = `입력 ${fmtTokens(t.input)} · 출력 ${fmtTokens(t.output)} · 캐시 읽기 ${fmtTokens(t.cacheRead)} · 캐시 쓰기 ${fmtTokens(t.cacheWrite)}${
        settings?.claudeProvider === 'cli' ? '\n구독 사용 중이라 실제 청구액이 아닌 참고값입니다.' : ''}`;
    };
    const bubble = (m: { role: string; content: string; usage?: TokenUsage }) => {
      const b = el('div', { class: `msg ${m.role}` });
      if (m.role === 'assistant') {
        b.innerHTML = renderAnswer(m.content);
        const c = parseAnswer(m.content).citations;
        if (c) cites.set(b, c);
        if (m.usage) b.appendChild(el('div', { class: 'usage-line' }, usageLine(m.usage)));
      }
      else b.textContent = m.content;
      return b;
    };

    const render = () => {
      logEl.innerHTML = '';
      if (!ready()) {
        logEl.innerHTML =
          settings?.claudeProvider === 'api'
            ? `<div class="ask-empty">API 키 방식으로 설정돼 있는데 키가 없습니다.<br>
          <button data-act="settings" class="primary">설정 열기</button></div>`
            : `<div class="ask-empty">이 PC에서 Claude Code를 찾지 못했습니다. Claude Code를 설치·로그인하거나, 설정에서 연결 방식을 바꿔 주세요.<br>
          <button data-act="settings" class="primary">설정 열기</button></div>`;
        return;
      }
      // 다른 논문의 답이 이 논문의 대화에 나오지 않게
      const mine = running?.docId === ctx.currentDoc()?.id ? running : null;
      if (!messages.length && !mine) {
        // 긴 설명 대신 눌러서 바로 보내는 예시 질문
        const examples = ['연구 질문과 핵심 결과를 정리해 줘', '연구 방법의 한계는?', '내 연구에 인용할 만한 부분은?', '통계 분석 결과를 쉽게 설명해 줘'];
        logEl.innerHTML = `<div class="ask-empty"><p class="ask-empty-title">이 논문에 대해 물어보세요</p>
          <div class="ask-chips">${examples.map((q) => `<button type="button" class="ask-chip" data-ask="${escapeHtml(q)}">${escapeHtml(q)}</button>`).join('')}</div>
          <p class="ask-empty-tip">본문을 드래그해 <b>Claude에게 묻기</b>를 누르면 그 부분을 두고 물을 수 있어요. 답의 <span class="cite-chip">1</span> 근거를 누르면 본문에서 찾아 줘요.</p></div>`;
        return;
      }
      for (const m of messages) logEl.appendChild(bubble(m));
      if (mine) logEl.appendChild(mine.bubble);
      logEl.scrollTop = logEl.scrollHeight;
    };

    const reload = async () => {
      const doc = ctx.currentDoc();
      const list = doc ? await api.chatHistory(doc.id) : [];
      if (ctx.currentDoc()?.id !== doc?.id) return; // 그사이 다른 논문으로 바꿈
      messages = list;
      render();
      void refreshDocUsage();
    };

    const setRunning = (on: boolean) => {
      sendBtn.disabled = on;
      stopBtn.hidden = !on;
    };

    const setQuote = (q: { text: string; page: number } | null) => {
      quote = q;
      quoteBox.hidden = !q;
      if (q) quoteBox.querySelector('blockquote')!.innerHTML = `<b>p.${q.page}</b> ${escapeHtml(q.text)}`;
    };
    quoteBox.querySelector('[data-act=unquote]')!.addEventListener('click', () => setQuote(null));

    /** 오류 후 다시 묻기용: 마지막 질문 */
    let lastAsk: { docId: string; question: string; quote: { text: string; page: number } | null } | null = null;
    const retry = () => {
      if (!lastAsk || running) return;
      // Claude Code 업데이트처럼 오래 걸린 뒤에 다른 논문을 보고 있으면, 앞 논문의 질문을 이 논문에 보내지 않는다
      if (ctx.currentDoc()?.id !== lastAsk.docId) return void toast({ title: '질문을 다시 보내지 않았어요', text: '다른 논문으로 바꿔서요. 그 논문을 열고 다시 물어 주세요.', kind: 'warn' });
      input.value = lastAsk.question;
      setQuote(lastAsk.quote);
      void send();
    };
    const note = (text: string) => {
      logEl.appendChild(el('div', { class: 'msg note-line' }, text));
      logEl.scrollTop = logEl.scrollHeight;
    };
    const lowerModel = async () => {
      const i = CLAUDE_MODELS.findIndex((m) => m.id === settings?.claudeModel);
      const next = CLAUDE_MODELS[i + 1];
      if (!next) return note('이미 가장 가벼운 모델입니다. Claude Code를 업데이트해 주세요.');
      settings = await api.setClaudeModel(next.id);
      await refreshSettings();
      note(`모델을 ${next.label.replace(/\s*\(.*\)$/, '')}(으)로 바꿨습니다. 다시 질문합니다…`);
      retry();
    };
    const updateCli = async (btn: HTMLButtonElement) => {
      btn.disabled = true;
      btn.textContent = '업데이트 중… (1~2분)';
      const r = await api.cliUpdate();
      if (r.ok) {
        note(`Claude Code를 ${r.version} 버전으로 업데이트했습니다. 다시 질문합니다…`);
        retry();
      } else {
        btn.disabled = false;
        btn.textContent = 'Claude Code 업데이트';
        const d = el('div', { class: 'msg error' }, '업데이트하지 못했습니다. 잠시 후 다시 눌러 보거나, 한 단계 낮은 모델로 바꿔 보세요.');
        if (r.detail) {
          const det = el('details');
          det.appendChild(el('summary', {}, '자세히'));
          det.appendChild(el('pre', {}, r.detail));
          d.appendChild(det);
        }
        logEl.appendChild(d);
        logEl.scrollTop = logEl.scrollHeight;
      }
    };

    /** 본문 읽기. 따로 연 사본을 읽으므로 다른 논문을 열어도 끊기지 않는다. 파일을 못 읽으면 화면에 떠 있는 것으로 */
    const readText = async (docId: string) => {
      const onScreen = viewer.pdf;
      let pdf;
      try {
        pdf = await openPdfCopy(api, docId);
      } catch (err) {
        if (onScreen && viewer.pdf === onScreen && ctx.currentDoc()?.id === docId) return fullText(onScreen);
        throw err;
      }
      try {
        return await fullText(pdf);
      } finally {
        void pdf.destroy();
      }
    };

    const send = async () => {
      const doc = ctx.currentDoc();
      const question = input.value.trim();
      if (!doc || !viewer.pdf || running || (!question && !quote)) return;
      if (!ready()) return render();
      const requestId = crypto.randomUUID();
      const userContent = quote ? `> (p.${quote.page}) ${quote.text}\n\n${question || '이 부분을 쉽게 설명해 주세요.'}` : question;
      messages.push({ id: requestId, docId: doc.id, role: 'user', content: userContent, createdAt: new Date().toISOString() });
      const b = el('div', { class: 'msg assistant pending' });
      b.textContent = '논문을 읽는 중…';
      running = { requestId, docId: doc.id, fileName: doc.fileName, bubble: b, text: '' };
      const q = quote;
      lastAsk = { docId: doc.id, question, quote: q };
      input.value = '';
      setQuote(null);
      setRunning(true);
      render();
      try {
        if (!textCache.has(doc.id)) textCache.set(doc.id, readText(doc.id));
        const { text, truncatedAtPage } = await textCache.get(doc.id)!;
        await api.ask({ requestId, docId: doc.id, question, quote: q ?? undefined, paperText: text, truncatedAtPage });
      } catch (err) {
        textCache.delete(doc.id);
        onEvent({ requestId, type: 'error', error: reasonOf(err) });
      }
    };

    const onEvent = (ev: AskEvent) => {
      if (!running || ev.requestId !== running.requestId) return;
      const r = running;
      if (ev.type === 'delta') {
        r.text += ev.text;
        r.bubble.innerHTML = renderAnswer(r.text);
        const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 80;
        if (nearBottom) logEl.scrollTop = logEl.scrollHeight;
        return;
      }
      running = null;
      setRunning(false);
      if (ctx.currentDoc()?.id !== r.docId) {
        if (ev.type === 'error') toast({ title: '질문의 답을 받지 못했어요', text: `${r.fileName}: ${ev.error}`, kind: 'warn', timeout: 12000 });
        return;
      }
      if (ev.type === 'done') {
        void reload();
      } else {
        void reload().then(() => {
          const err = el('div', { class: 'msg error' });
          err.appendChild(el('div', {}, ev.error));
          if (ev.action === 'settings') err.appendChild(el('button', { 'data-act': 'settings' }, '설정 열기'));
          if (ev.action === 'update') err.appendChild(el('button', { 'data-act': 'cli-update', class: 'primary' }, 'Claude Code 업데이트'));
          if (ev.action === 'update' || ev.action === 'model') err.appendChild(el('button', { 'data-act': 'model-down' }, '한 단계 낮은 모델로'));
          if (ev.action === 'login') err.appendChild(el('button', { 'data-act': 'cli-login', class: 'primary' }, 'Claude 로그인'));
          if (ev.action === 'billing') {
            const a = el('a', { href: BILLING_URL, target: '_blank', class: 'err-btn' }, 'Plans & Billing 열기');
            err.appendChild(a);
          }
          if (ev.detail) {
            const d = el('details');
            d.appendChild(el('summary', {}, '자세히'));
            d.appendChild(el('pre', {}, ev.detail));
            err.appendChild(d);
          }
          logEl.appendChild(err);
          logEl.scrollTop = logEl.scrollHeight;
        });
      }
    };
    api.onAskEvent(onEvent);

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void send();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void send();
      }
    });
    stopBtn.addEventListener('click', () => running && void api.cancelAsk(running.requestId));
    form.querySelector('[data-act=clear]')!.addEventListener('click', async () => {
      const doc = ctx.currentDoc();
      if (!doc || running || !messages.length) return;
      if (!(await appConfirm('이 논문의 Claude 대화 기록을 모두 지울까요?', { ok: '지우기', danger: true }))) return;
      await api.clearChat(doc.id);
      await reload();
    });

    // 답변 안의 (p.N) → 그 쪽으로 이동, 설정 버튼
    document.getElementById('sidebar')!.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const chip = t.closest<HTMLElement>('.cite-chip');
      if (chip) {
        e.preventDefault();
        const c = cites.get(chip.closest<HTMLElement>('.msg')!)?.find((x) => x.id === Number(chip.dataset.cite));
        if (c) {
          bus.emit('nav:record', undefined);
          bus.emit('cite:show', c);
        }
        return;
      }
      const link = t.closest<HTMLElement>('.page-link');
      if (link) {
        e.preventDefault();
        bus.emit('nav:record', undefined);
        viewer.scrollTo(Number(link.dataset.page));
      }
      const exampleQ = t.closest<HTMLElement>("[data-ask]");
      if (exampleQ) {
        input.value = exampleQ.dataset.ask!;
        form.requestSubmit();
        return;
      }
      if (t.closest('[data-act=settings]')) window.dispatchEvent(new CustomEvent('app:command', { detail: 'settings' }));
      const upd = t.closest<HTMLButtonElement>('[data-act=cli-update]');
      if (upd) void updateCli(upd);
      if (t.closest('[data-act=model-down]')) void lowerModel();
      if (t.closest('[data-act=cli-login]')) window.dispatchEvent(new CustomEvent('app:command', { detail: 'cli-login' }));
      const tab = t.closest<HTMLElement>('[data-tab]')?.dataset.tab;
      if (tab) showSidebarTab(tab);
    });

    const openPanel = () => {
      showSidebarTab('ask');
      input.focus();
    };
    bus.on('ask:quote', (q) => {
      setQuote(q);
      openPanel();
    });
    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'ask' && ctx.currentDoc()) openPanel();
    });

    bus.on('document:opened', () => {
      setQuote(null);
      void reload();
    });
    bus.on('document:closed', () => {
      messages = [];
      setQuote(null);
      render();
    });
    void refreshSettings().then(render);
  },
};
