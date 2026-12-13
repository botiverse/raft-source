// Text that is not Raft's and arrives in pieces (a job's log, a child program's output the CLI reads), put behind the
// gutter as it comes (#wg-ax:#81). None of it may start a line at the left: every line gets `  │ ` in front, a line
// being what follows any character a reader splits on (RAFT_FRAME_BREAKS: LF, CR, VT, FF, U+001C to U+001E, NEL,
// U+2028, U+2029). The break character itself is kept. A line cut by the end of a chunk goes on in the next without a
// second prefix; `end` closes a line left open, so the line of Raft's that follows starts at the left.
//
// Two streams that one reader may see as one (a program's stdout and stderr under `2>&1`) are a pair
// (createGutterStreamPair): each keeps its own place in its own line, so each is right when it is read alone, and when
// the output moves from one stream to the other, the stream being left first closes a line it left open.
import { AGENT_BODY_CONTINUATION_PREFIX, RAFT_FRAME_BREAKS } from "@botiverse/raft-shared/src/agentCliSurface";

export interface GutterFramer {
  frame(text: string): string;
  end(): string;
}

export function createGutterFramer(): GutterFramer {
  let atLineStart = true;
  return {
    frame(text: string): string {
      let out = "";
      for (const char of text) {
        if (RAFT_FRAME_BREAKS.has(char.codePointAt(0)!)) {
          out += char;
          atLineStart = true;
          continue;
        }
        if (atLineStart) out += AGENT_BODY_CONTINUATION_PREFIX;
        atLineStart = false;
        out += char;
      }
      return out;
    },
    end(): string {
      const open = !atLineStart;
      atLineStart = true;
      return open ? "\n" : "";
    },
  };
}

/** One stream of a pair: `write` sends a piece behind the gutter, `end` closes a line it left open. */
export interface GutterStream {
  write(text: string): void;
  end(): void;
}

/**
 * Two streams of someone else's output, each behind the gutter, for a reader that may see them as one (`2>&1`), or
 * either one alone. Each stream has its own framer: where it is in its own line is its own, so a stream read alone
 * never has a piece at the left because the other one spoke. Before a piece goes out on one stream, the other stream
 * closes a line it left open (a line break on that stream): read as one, the piece then starts a line of its own behind
 * its gutter, and so does the next piece of the stream that was left.
 *
 * The price: a line one stream was still writing when the other spoke is cut there, and goes on behind a new gutter.
 */
export function createGutterStreamPair(writeFirst: (framed: string) => void, writeSecond: (framed: string) => void): [GutterStream, GutterStream] {
  const frames = [createGutterFramer(), createGutterFramer()] as const;
  const writes = [writeFirst, writeSecond] as const;
  const stream = (own: 0 | 1): GutterStream => ({
    write(text: string): void {
      if (text === "") return;
      const other = own === 0 ? 1 : 0;
      const closing = frames[other].end();
      if (closing) writes[other](closing);
      writes[own](frames[own].frame(text));
    },
    end(): void {
      const closing = frames[own].end();
      if (closing) writes[own](closing);
    },
  });
  return [stream(0), stream(1)];
}
