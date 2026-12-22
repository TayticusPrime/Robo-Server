/** Scrolling log of sent and received messages plus connection events. */
export class Terminal {
  private static readonly MAX_LINES = 500;

  constructor(private readonly el: HTMLElement) {}

  /** Connection and status events. */
  system(text: string, level: 'info' | 'error' = 'info'): void {
    this.add(level === 'error' ? 'error' : 'system', '•', '', text);
  }

  /** A message this page sent. */
  sent(text: string, to: string): void {
    this.add('sent', '→', `to ${to}`, text);
  }

  /** A message this page received. The topic is shown unless it is the default one. */
  received(from: string, data: unknown, topic?: string): void {
    this.add('received', '←', `from ${from}${topic && topic !== 'default' ? ` [${topic}]` : ''}`, describe(data));
  }

  private add(kind: string, arrow: string, who: string, text: string): void {
    const line = document.createElement('div');
    line.className = `line ${kind}`;
    const time = new Date().toLocaleTimeString();
    // textContent only: message text comes from the other side and must not be parsed as HTML.
    for (const [cls, value] of [
      ['time', time],
      ['arrow', arrow],
      ['who', who],
      ['text', text],
    ] as const) {
      if (!value) continue;
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = value;
      line.append(span);
    }
    const atBottom = this.el.scrollTop + this.el.clientHeight >= this.el.scrollHeight - 4;
    this.el.append(line);
    while (this.el.childElementCount > Terminal.MAX_LINES) this.el.firstElementChild?.remove();
    if (atBottom) this.el.scrollTop = this.el.scrollHeight;
    console.log(`[terminal] ${arrow} ${who} ${text}`.replace(/\s+/g, ' '));
  }
}

/** Show `{ type: 'message', text }` as its text, anything else as JSON. */
function describe(data: unknown): string {
  if (typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'message') {
    const text = (data as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return JSON.stringify(data);
}
