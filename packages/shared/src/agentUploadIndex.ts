// The agent's local upload index (design: agent migration part 2, §B2).
//
// `raft attachment upload` of a file inside the agent workspace appends one
// entry here: which workspace file was uploaded, its size, mtime and sha256,
// and the attachment it became. A later migration step reads it to know which
// files are worth asking the Server about. It is a hint only: the Server's own
// stored hash decides whether a file is already on Raft, so an index the agent
// edited or the CLI got wrong can only save less, never move less.
//
// The file lives in the workspace, so it migrates with the agent; the
// migration export keeps it whatever the ignore files say (ALWAYS_MOVED_ROOT_PATHS).

/** Workspace-relative path of the index, `/`-separated. */
export const AGENT_UPLOAD_INDEX_FILE = ".raft/attachments-sent.jsonl";

/** Entry format version; readers skip lines with any other `v`. */
export const AGENT_UPLOAD_INDEX_VERSION = 1;

/** Most entries kept; past it the oldest uploads are dropped. */
export const AGENT_UPLOAD_INDEX_MAX_ENTRIES = 5000;

/** An index file larger than this is not read (treated as corrupt and rewritten). */
export const AGENT_UPLOAD_INDEX_MAX_BYTES = 4 * 1024 * 1024;

/** One line of the index. */
export interface AgentUploadIndexEntry {
  v: typeof AGENT_UPLOAD_INDEX_VERSION;
  /** Workspace-relative, `/`-separated, of the file's real path. */
  path: string;
  size: number;
  /** mtime in nanoseconds, as a decimal string (it does not fit a JSON number). */
  mtimeNs: string;
  /** Lower-case hex sha256 of the bytes uploaded. */
  sha256: string;
  attachmentId: string;
  /** ISO-8601 time the upload finished. */
  uploadedAt: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const DECIMAL = /^[0-9]{1,24}$/;

/** The entry a parsed line holds, or null when it is not a valid current-version entry. */
export function parseAgentUploadIndexEntry(value: unknown): AgentUploadIndexEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  if (entry.v !== AGENT_UPLOAD_INDEX_VERSION) return null;
  const { path, size, mtimeNs, sha256, attachmentId, uploadedAt } = entry;
  if (typeof path !== "string" || path.length === 0 || path.length > 4096) return null;
  if (path.startsWith("/") || path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
  if (typeof mtimeNs !== "string" || !DECIMAL.test(mtimeNs)) return null;
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) return null;
  if (typeof attachmentId !== "string" || attachmentId.length === 0 || attachmentId.length > 128) return null;
  if (typeof uploadedAt !== "string" || Number.isNaN(Date.parse(uploadedAt))) return null;
  return { v: AGENT_UPLOAD_INDEX_VERSION, path, size, mtimeNs, sha256, attachmentId, uploadedAt };
}
