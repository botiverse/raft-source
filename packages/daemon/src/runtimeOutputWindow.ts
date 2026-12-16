const MAX_STDOUT_LINES = 8;
const MAX_STDOUT_LINE_LENGTH = 240;
const MAX_STDERR_LINES = 8;
const MAX_STDERR_LINE_LENGTH = 240;

function pushRecentLines(
  lines: string[],
  chunk: string,
  maxLines: number,
  maxLineLength: number,
): string[] {
  if (maxLines <= 0) return [];
  const tail: string[] = [];
  let end = chunk.length;
  while (end > 0 && tail.length < maxLines) {
    const nl = chunk.lastIndexOf("\n", end - 1);
    const text = chunk.slice(nl + 1, end).trim();
    if (text) {
      tail.push(
        text.length > maxLineLength
          ? `${text.slice(0, maxLineLength)}...`
          : text,
      );
    }
    end = nl;
  }
  if (tail.length === 0) return lines.slice(-maxLines);
  tail.reverse();
  if (tail.length >= maxLines) return tail;
  const keep = maxLines - tail.length;
  return [...lines.slice(-keep), ...tail];
}

export function pushRecentStderr(lines: string[], chunk: string): string[] {
  return pushRecentLines(lines, chunk, MAX_STDERR_LINES, MAX_STDERR_LINE_LENGTH);
}

export function pushRecentStdout(lines: string[], chunk: string): string[] {
  return pushRecentLines(lines, chunk, MAX_STDOUT_LINES, MAX_STDOUT_LINE_LENGTH);
}

export class DecisionErrorWindow {
  private progressEpoch = 0;
  private stderrEpoch = 0;
  private stderrLines: string[] = [];
  private runtimeError: { epoch: number; message: string } | null = null;

  noteRuntimeProgress(): void {
    this.progressEpoch += 1;
  }

  recordStderr(text: string): void {
    const base = this.stderrEpoch === this.progressEpoch ? this.stderrLines : [];
    this.stderrLines = pushRecentStderr(base, text);
    this.stderrEpoch = this.progressEpoch;
  }

  recordRuntimeError(message: string): void {
    this.runtimeError = { epoch: this.progressEpoch, message };
  }

  currentStderrLines(): string[] {
    return this.stderrEpoch === this.progressEpoch ? this.stderrLines : [];
  }

  currentRuntimeError(): string | null {
    if (!this.runtimeError || this.runtimeError.epoch !== this.progressEpoch) return null;
    return this.runtimeError.message;
  }

  currentErrorCandidates(): string[] {
    return [
      this.currentRuntimeError(),
      ...this.currentStderrLines(),
    ].filter((value): value is string => !!value);
  }
}
