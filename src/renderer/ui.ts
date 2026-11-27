// 화면 공통 도우미.

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** 메모 입력 창. 저장하면 내용, 취소하면 null */
export function openNoteEditor(opts: { quote: string; initial: string }): Promise<string | null> {
  const dlg = document.getElementById('note-dialog') as HTMLDialogElement;
  const quote = dlg.querySelector('blockquote')!;
  const ta = dlg.querySelector('textarea')!;
  quote.textContent = opts.quote;
  ta.value = opts.initial;
  dlg.showModal();
  ta.focus();
  return new Promise((resolve) => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        dlg.close('save');
      }
    };
    ta.addEventListener('keydown', onKey);
    dlg.addEventListener(
      'close',
      () => {
        ta.removeEventListener('keydown', onKey);
        resolve(dlg.returnValue === 'save' ? ta.value : null);
        dlg.returnValue = '';
      },
      { once: true },
    );
  });
}

/** 한 줄 입력 창 (Electron에는 window.prompt가 없다). 취소하면 null */
export function askText(opts: { title: string; initial?: string; placeholder?: string }): Promise<string | null> {
  const dlg = document.getElementById('text-dialog') as HTMLDialogElement;
  dlg.querySelector('h3')!.textContent = opts.title;
  const input = dlg.querySelector('input')!;
  input.value = opts.initial ?? '';
  input.placeholder = opts.placeholder ?? '';
  dlg.showModal();
  input.select();
  return new Promise((resolve) => {
    dlg.addEventListener(
      'close',
      () => {
        resolve(dlg.returnValue === 'save' && input.value.trim() ? input.value.trim() : null);
        dlg.returnValue = '';
      },
      { once: true },
    );
  });
}

/** 오른쪽 패널 탭 전환 ('notes' | 'ask') */
export function showSidebarTab(tab: string): void {
  document.body.classList.remove('sidebar-hidden');
  document.querySelectorAll<HTMLElement>('#sidebar [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll<HTMLElement>('#sidebar [data-panel]').forEach((p) => (p.hidden = p.dataset.panel !== tab));
}

/** 답변용 간단한 Markdown → HTML (굵게, 코드, 제목, 목록, 인용). 먼저 이스케이프하므로 안전하다. */
export function renderMarkdown(src: string): string {
  const inline = (s: string) =>
    escapeHtml(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\(p\.\s?(\d+)(?:[-–~]\d+)?\)/g, '<a href="#" class="page-link" data-page="$1">$&</a>');
  const out: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of src.split('\n')) {
    const line = raw.trimEnd();
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
      if (list !== 'ul') (closeList(), out.push('<ul>'), (list = 'ul'));
      out.push(`<li>${inline(m[1])}</li>`);
    } else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      if (list !== 'ol') (closeList(), out.push('<ol>'), (list = 'ol'));
      out.push(`<li>${inline(m[1])}</li>`);
    } else {
      closeList();
      if ((m = line.match(/^#{1,6}\s+(.*)$/))) out.push(`<h4>${inline(m[1])}</h4>`);
      else if ((m = line.match(/^>\s?(.*)$/))) out.push(`<blockquote>${inline(m[1])}</blockquote>`);
      else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  return out.join('');
}

// ---- 알림(토스트)·확인 창: 윈도우 기본 경고창(alert/confirm) 대신 앱 안에서 띄운다 ----

export interface ToastAction {
  label: string;
  primary?: boolean;
  run?: () => void;
}

/** 오른쪽 아래에 잠깐 뜨는 알림. 반환값을 부르면 바로 닫힌다. */
export function toast(opts: { title: string; text?: string; actions?: ToastAction[]; timeout?: number; kind?: 'info' | 'ok' | 'warn' }): () => void {
  let box = document.getElementById('toasts');
  if (!box) {
    box = el('div', { id: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.appendChild(box);
  }
  const t = el('div', { class: `toast ${opts.kind ?? 'info'}` });
  t.innerHTML = `<div class="toast-body"><b>${escapeHtml(opts.title)}</b>${opts.text ? `<span>${escapeHtml(opts.text)}</span>` : ''}</div>`;
  const acts = el('div', { class: 'toast-actions' });
  const close = () => {
    t.classList.add('out');
    setTimeout(() => t.remove(), 200);
  };
  for (const a of opts.actions ?? []) {
    const b = el('button', { type: 'button', class: a.primary ? 'primary' : '' }, a.label);
    b.addEventListener('click', () => {
      close();
      a.run?.();
    });
    acts.appendChild(b);
  }
  const x = el('button', { type: 'button', class: 'toast-x', title: '닫기', 'aria-label': '닫기' }, '×');
  x.addEventListener('click', close);
  acts.appendChild(x);
  t.appendChild(acts);
  box.appendChild(t);
  const ms = opts.timeout ?? (opts.actions?.length ? 12000 : 5000);
  if (ms > 0) setTimeout(close, ms);
  return close;
}

function appDialog(opts: { title: string; message: string; ok: string; cancel?: string; danger?: boolean; check?: { label: string; checked?: boolean } }): Promise<{ ok: boolean; checked: boolean }> {
  let dlg = document.getElementById('app-dialog') as HTMLDialogElement | null;
  if (!dlg) {
    dlg = el('dialog', { id: 'app-dialog' });
    document.body.appendChild(dlg);
  }
  const check = opts.check
    ? `<label class="check app-dialog-check"><input type="checkbox" name="app-check"${opts.check.checked ? ' checked' : ''}> ${escapeHtml(opts.check.label)}</label>`
    : '';
  dlg.innerHTML = `<form method="dialog"><h3>${escapeHtml(opts.title)}</h3><p class="app-dialog-msg">${escapeHtml(opts.message)}</p>${check}
    <menu>${opts.cancel ? `<button value="cancel">${escapeHtml(opts.cancel)}</button>` : ''}<button value="ok" class="${opts.danger ? 'danger' : 'primary'}">${escapeHtml(opts.ok)}</button></menu></form>`;
  const d = dlg;
  d.returnValue = '';
  d.showModal();
  (d.querySelector('button[value=ok]') as HTMLButtonElement).focus();
  return new Promise((resolve) =>
    d.addEventListener(
      'close',
      () => resolve({ ok: d.returnValue === 'ok', checked: !!d.querySelector<HTMLInputElement>('[name=app-check]')?.checked }),
      { once: true },
    ),
  );
}

/** 앱 안의 안내 창 (확인 버튼 하나) */
export function appAlert(message: string, title = '알림'): Promise<void> {
  return appDialog({ title, message, ok: '확인' }).then(() => undefined);
}

/** 앱 안의 확인 창. 확인을 누르면 true */
export function appConfirm(message: string, opts: { title?: string; ok?: string; danger?: boolean } = {}): Promise<boolean> {
  return appDialog({ title: opts.title ?? '확인', message, ok: opts.ok ?? '확인', cancel: '취소', danger: opts.danger }).then((r) => r.ok);
}

/** 체크 상자 하나가 붙은 확인 창. 취소하면 null, 확인하면 체크 여부 */
export function appConfirmCheck(
  message: string,
  opts: { title?: string; ok?: string; danger?: boolean; check: { label: string; checked?: boolean } },
): Promise<{ checked: boolean } | null> {
  return appDialog({ title: opts.title ?? '확인', message, ok: opts.ok ?? '확인', cancel: '취소', danger: opts.danger, check: opts.check }).then((r) =>
    r.ok ? { checked: r.checked } : null,
  );
}

// ---- 하이라이트 색의 뜻 (설정에서 바꿀 수 있음) ----
const colorNames: Record<string, string> = {};
export function setColorLabels(m: Record<string, string>): void {
  Object.assign(colorNames, m);
  window.dispatchEvent(new Event('app:color-labels'));
}
/** 색의 뜻 (예: '#ffd54f' → '핵심'). 모르는 색이면 fallback */
export function colorLabel(value: string, fallback = ''): string {
  return colorNames[value] || fallback;
}

/**
 * 옆으로 붙는 창(시트): 화면 오른쪽에 붙어 논문을 가리지 않고, 뒤의 논문도 계속 스크롤·선택할 수 있다.
 * (서지·번역처럼 읽으면서 보는 창. 꼭 답해야 하는 확인 창은 appConfirm처럼 가운데에 띄운다)
 */
export function showSheet(dlg: HTMLDialogElement): void {
  dlg.classList.add('sheet');
  if (dlg.open) return;
  dlg.show();
  if (!dlg.dataset.sheetKeys) {
    dlg.dataset.sheetKeys = '1';
    dlg.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        dlg.close();
      }
    });
  }
  (dlg.querySelector<HTMLElement>('input:not([type=hidden]), textarea, button.primary') ?? dlg).focus?.();
}
