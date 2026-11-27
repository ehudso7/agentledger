/**
 * Incremental Server-Sent Events parser. Feed it decoded text in arbitrary
 * chunks; it calls `onData` with each event's parsed JSON `data` payload.
 * Non-JSON data (such as OpenAI's "[DONE]") is ignored. The bytes themselves
 * are passed to the client untouched elsewhere; this only observes them.
 */
export class SseJsonParser {
  private buffer = "";
  private readonly maxBuffer: number;

  constructor(
    private readonly onData: (data: unknown) => void,
    options: { maxBufferBytes?: number } = {},
  ) {
    this.maxBuffer = options.maxBufferBytes ?? 4 * 1024 * 1024;
  }

  push(text: string): void {
    this.buffer += text;
    for (;;) {
      const match = /\r\n\r\n|\n\n|\r\r/.exec(this.buffer);
      if (!match) break;
      const raw = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.dispatch(raw);
    }
    // A single event larger than the cap cannot carry usage we need; drop it rather than grow without bound.
    if (this.buffer.length > this.maxBuffer) this.buffer = "";
  }

  /** Flush a trailing event that was not followed by a blank line. */
  end(): void {
    if (this.buffer.trim()) this.dispatch(this.buffer);
    this.buffer = "";
  }

  private dispatch(raw: string): void {
    const dataLines: string[] = [];
    for (const line of raw.split(/\r\n|\n|\r/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(line.startsWith("data: ") ? 6 : 5));
    }
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n").trim();
    if (!data || data === "[DONE]") return;
    try {
      this.onData(JSON.parse(data));
    } catch {
      // Not JSON; nothing to account for.
    }
  }
}
