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
