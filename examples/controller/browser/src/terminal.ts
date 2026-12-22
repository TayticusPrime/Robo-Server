/**
 * Scrolling log of sent and received messages plus connection events. With a `storageKey`, the
 * lines are kept in sessionStorage, so they survive a page refresh (per browser tab).
 */
export class Terminal {
  private static readonly MAX_LINES = 500;
  private lines: TerminalLine[] = [];

  constructor(
    private readonly el: HTMLElement,
    private readonly storageKey?: string,
  ) {
    for (const line of this.load()) this.render(line);
    this.lines = this.lines.slice(-Terminal.MAX_LINES);
    this.el.scrollTop = this.el.scrollHeight;
  }

  /** Connection and status events. */
  system(text: string, level: 'info' | 'error' = 'info'): void {
    this.add({ kind: level === 'error' ? 'error' : 'system', arrow: '•', who: '', text });
  }

  /** A message this page sent. */
  sent(text: string, to: string): void {
    this.add({ kind: 'sent', arrow: '→', who: `to ${to}`, text });
  }

  /** A message this page received. The topic is shown unless it is the default one. */
  received(from: string, data: unknown, topic?: string): void {
    this.add({ kind: 'received', arrow: '←', who: `from ${from}${topic && topic !== 'default' ? ` [${topic}]` : ''}`, text: describe(data) });
  }

  /** Remove every line, including the stored ones. */
  clear(): void {
    this.lines = [];
    this.el.replaceChildren();
    this.save();
  }

  private add(line: Omit<TerminalLine, 'time'>): void {
    const full: TerminalLine = { ...line, time: new Date().toLocaleTimeString() };
    const atBottom = this.el.scrollTop + this.el.clientHeight >= this.el.scrollHeight - 4;
    this.render(full);
    if (atBottom) this.el.scrollTop = this.el.scrollHeight;
    this.save();
    console.log(`[terminal] ${full.arrow} ${full.who} ${full.text}`.replace(/\s+/g, ' '));
  }

  private render(line: TerminalLine): void {
    const div = document.createElement('div');
    div.className = `line ${line.kind}`;
    // textContent only: message text comes from the other side and must not be parsed as HTML.
    for (const [cls, value] of [
      ['time', line.time],
      ['arrow', line.arrow],
      ['who', line.who],
      ['text', line.text],
    ] as const) {
      if (!value) continue;
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = value;
      div.append(span);
    }
    this.el.append(div);
    this.lines.push(line);
    while (this.el.childElementCount > Terminal.MAX_LINES) {
      this.el.firstElementChild?.remove();
      this.lines.shift();
    }
  }

  private load(): TerminalLine[] {
    if (!this.storageKey) return [];
    try {
      const stored: unknown = JSON.parse(sessionStorage.getItem(this.storageKey) ?? '[]');
      return Array.isArray(stored) ? stored.filter(isLine) : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    if (!this.storageKey) return;
    try {
      sessionStorage.setItem(this.storageKey, JSON.stringify(this.lines));
    } catch {
      // Storage full or unavailable: the log still works, it just won't survive a refresh.
    }
  }
}

interface TerminalLine {
  kind: string;
  arrow: string;
  who: string;
  text: string;
  time: string;
}

function isLine(value: unknown): value is TerminalLine {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return ['kind', 'arrow', 'who', 'text', 'time'].every((k) => typeof v[k] === 'string');
}

/** Show `{ type: 'message', text }` as its text, anything else as JSON. */
function describe(data: unknown): string {
  if (typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'message') {
    const text = (data as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return JSON.stringify(data);
}
