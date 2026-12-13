import { hasColumnZeroCapability, hasMessageFramesCapability, RAFT_CLIENT_CAPABILITIES_HEADER } from "@botiverse/raft-shared";

/**
 * The writing this request's reader reads: the attached-frames writing only
 * when the request declares MESSAGE_FRAMES_CAPABILITY in its
 * `X-Raft-Client-Capabilities`; the writing from before for every other (a
 * request without the header, with one that does not parse, or from a
 * Computer, CLI or SDK released before the frames writing).
 *
 * Every agent-facing text the Server composes, and every page it measures in
 * the form the reader prints, takes the writing from here and passes it to
 * the shared writer. Nothing under packages/server reads the writers'
 * compiled default (RAFT_MESSAGE_FRAMES_WRITING): the Server is deployed
 * before, after or without the clients that read it, so the default says
 * nothing about the reader (messageFramesWriting.guard.test.ts).
 */
export function requestMessageFrames(req: { header(name: string): string | undefined }): boolean {
  return hasMessageFramesCapability(req.header(RAFT_CLIENT_CAPABILITIES_HEADER));
}

/**
 * Whether this request's CLI declared COLUMN_ZERO_CAPABILITY: its printers
 * never put someone else's text at the start of a line. Only then may a text
 * the Server composes for it say that a `[Raft …]` notice counts by where it
 * stands (the external agent's guide). A request without the header, or from
 * a CLI released before the printers' fix, gets no such sentence.
 */
export function requestColumnZero(req: { header(name: string): string | undefined }): boolean {
  return hasColumnZeroCapability(req.header(RAFT_CLIENT_CAPABILITIES_HEADER));
}
