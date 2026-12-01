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

/**
 * 창(dialog) 안 입력 칸에서 Enter 누르기.
 * 브라우저 기본: <form method="dialog">에서 Enter는 "첫 번째 버튼"을 누른 것으로 친다. 이 앱의 창은 모두 [취소]·[나중에]가
 * 첫 번째라서, 이름을 쓰고 Enter를 누르면 조용히 취소돼 아무것도 만들어지지 않았다 (컬렉션이 추가되지 않던 원인).
 * 그래서 기본 동작을 막고: data-enter="primary"인 창은 주 버튼(.primary)을 누르고, 그 밖의 창은 아무것도 하지 않는다
 * (서지 창처럼 칸이 많은 창이 Enter 한 번에 닫히거나 저장되지 않게). 한글 입력 중(조합 중) Enter는 글자 확정이므로 건드리지 않는다.
 */
export function installDialogEnterKey(): void {
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (!(t instanceof HTMLInputElement) || ['button', 'submit', 'reset'].includes(t.type)) return;
      const form = t.closest<HTMLFormElement>('form[method=dialog]');
      if (!form) return;
      e.preventDefault();
      if (form.dataset.enter === 'primary') {
        const primary = form.querySelector<HTMLButtonElement>('button.primary');
        if (primary) form.requestSubmit(primary);
      }
    },
    true,
  );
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

/** 버튼 여러 개 중 하나를 고르는 창. 고른 버튼의 value, Esc로 닫으면 null. 첫 번째 primary 버튼에 처음 초점이 간다 */
export function appChoose(message: string, opts: { title: string; choices: Array<{ value: string; label: string; primary?: boolean }> }): Promise<string | null> {
  let dlg = document.getElementById('app-dialog') as HTMLDialogElement | null;
  if (!dlg) {
    dlg = el('dialog', { id: 'app-dialog' });
    document.body.appendChild(dlg);
  }
  dlg.innerHTML = `<form method="dialog"><h3>${escapeHtml(opts.title)}</h3><p class="app-dialog-msg">${escapeHtml(message)}</p>
    <menu>${opts.choices.map((c) => `<button value="${escapeHtml(c.value)}" class="${c.primary ? 'primary' : ''}">${escapeHtml(c.label)}</button>`).join('')}</menu></form>`;
  const d = dlg;
  d.returnValue = '';
  d.showModal();
  (d.querySelector<HTMLButtonElement>('button.primary') ?? d.querySelector('button'))?.focus();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue || null), { once: true }));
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

/**
 * 옆에 띄우는 창(showSheet)을 끌어서 옮기고 크기를 바꿀 수 있게 한다. 자리와 크기는 기억한다.
 * - handle을 끌면 옮긴다(안의 버튼·입력 칸은 빼고). 두 번 누르면 처음 자리·크기로
 * - 크기는 창 오른쪽 아래 모서리(CSS resize)로 바꾼다. 사용자가 바꾼 것만 기억한다
 * - 창 전체가 언제나 프로그램 창 안에 있다. 프로그램 창을 줄이거나 창의 내용이 늘어나도 안으로 들어온다.
 *   이때 줄인 크기는 기억하지 않으므로, 프로그램 창을 다시 키우면 사용자가 정한 자리·크기로 돌아간다
 * - 글자 크기 설정은 창을 확대(zoom)한다: 기억하는 값과 잰 값은 화면 기준, style에 넣는 값은 확대하기 전 기준
 * 띄운 직후에 돌려받은 함수를 부르면 기억한 자리를 적용한다.
 */
export function makeMovable(dlg: HTMLDialogElement, handle: HTMLElement, storageKey: string): () => void {
  type Box = { left?: number; top?: number; width?: number; height?: number };
  const PAD = 6;
  let box: Box = {};
  try {
    const v = JSON.parse(localStorage.getItem(storageKey) || '{}') as Record<string, unknown>;
    for (const k of ['left', 'top', 'width', 'height'] as const) if (typeof v?.[k] === 'number' && Number.isFinite(v[k])) box[k] = v[k] as number;
  } catch {
    box = {};
  }
  const write = () => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(box));
    } catch {
      // 저장하지 못해도 이번에는 그대로 쓴다
    }
  };
  const zoomOf = () => (dlg as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom ?? 1;
  /** 코드가 정한 크기 (style 값). 이것과 다르면 사용자가 모서리를 끌어 바꾼 것이다 */
  let set = { width: '', height: '' };
  let dragging = false;

  /** 화면 기준 자리로 옮긴다 (창 전체가 들어오게 당겨서) */
  const place = (left: number, top: number) => {
    const z = zoomOf();
    const r = dlg.getBoundingClientRect();
    dlg.style.left = `${Math.max(PAD, Math.min(left, window.innerWidth - r.width - PAD)) / z}px`;
    dlg.style.top = `${Math.max(PAD, Math.min(top, window.innerHeight - r.height - PAD)) / z}px`;
    dlg.style.right = 'auto';
    dlg.style.bottom = 'auto';
  };
  const fullHeight = () => `${(window.innerHeight - PAD * 2) / zoomOf()}px`;
  /** 기억한 자리·크기를 지금 프로그램 창에 맞춰 적용한다 */
  const apply = () => {
    if (!dlg.open) return;
    // 나타나는 움직임(animation)이 잰 자리를 흔들지 않게
    dlg.style.animation = 'none';
    const z = zoomOf();
    for (const k of ['left', 'top', 'right', 'bottom', 'width', 'height', 'maxWidth', 'maxHeight'] as const) dlg.style[k] = '';
    if (box.width) dlg.style.width = `${Math.min(box.width, window.innerWidth - PAD * 2) / z}px`;
    if (box.height) dlg.style.height = `${Math.min(box.height, window.innerHeight - PAD * 2) / z}px`;
    set = { width: dlg.style.width, height: dlg.style.height };
    dlg.style.maxWidth = `${(window.innerWidth - PAD * 2) / z}px`;
    // 옮겼거나 높이를 정했으면 프로그램 창 높이까지 쓴다. 아니면 처음처럼 위쪽 도구 막대를 가리지 않는다
    if (box.top !== undefined || box.height) dlg.style.maxHeight = fullHeight();
    // 오른쪽에 붙어 있으면 모서리를 끌 때 왼쪽으로 커지므로, 처음 자리도 왼쪽 위 기준으로 바꿔 둔다
    const first = dlg.getBoundingClientRect();
    place(box.left ?? first.left, box.top ?? first.top);
  };

  handle.classList.add('move-handle');
  const interactive = 'button, input, textarea, select, a, label';
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(interactive)) return;
    e.preventDefault();
    const r = dlg.getBoundingClientRect();
    const dx = e.clientX - r.left;
    const dy = e.clientY - r.top;
    let moved = false;
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      // 두 번 누를 때의 작은 떨림은 옮긴 것으로 치지 않는다
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 4) return;
      moved = true;
      dragging = true;
      place(ev.clientX - dx, ev.clientY - dy);
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      dragging = false;
      if (!moved) return;
      const now = dlg.getBoundingClientRect();
      box = { ...box, left: now.left, top: now.top };
      write();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  handle.addEventListener('dblclick', (e) => {
    if ((e.target as HTMLElement).closest(interactive)) return;
    box = {};
    write();
    apply();
  });
  new ResizeObserver(() => {
    if (!dlg.open || dragging) return;
    // 모서리를 끌면 브라우저가 style에 크기를 적는다: 코드가 정한 값과 다를 때만 사용자가 바꾼 것
    const userW = !!dlg.style.width && dlg.style.width !== set.width;
    const userH = !!dlg.style.height && dlg.style.height !== set.height;
    if (userW || userH) {
      dlg.style.maxHeight = fullHeight();
      set = { width: dlg.style.width, height: dlg.style.height };
      const now = dlg.getBoundingClientRect();
      box = { ...box, ...(userW ? { width: now.width } : {}), ...(userH ? { height: now.height } : {}) };
      write();
    }
    // 커진 만큼 프로그램 창 밖으로 나갔으면 안으로 당긴다
    const r = dlg.getBoundingClientRect();
    if (dlg.style.left && (r.right > window.innerWidth - PAD + 1 || r.bottom > window.innerHeight - PAD + 1)) place(r.left, r.top);
  }).observe(dlg);
  window.addEventListener('resize', apply);
  return apply;
}
