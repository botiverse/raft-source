// #wg-agent-migration:#34 (b): the daemon moves workspace chunks only over
// HTTPS. A presigned chunk URL is a bearer credential and the chunk is the
// workspace in plain tar+gzip, so a plaintext URL (a misconfigured storage
// endpoint, or a server that should not be trusted with the choice) is
// refused before any byte is sent or read. Plain http is allowed only to a
// loopback host: local development (./raftdev's RustFS on localhost) and the
// daemon's own tests, where nothing leaves the machine.

export class AgentMigrationInsecureObjectUrlError extends Error {
  readonly code = "MIGRATION_CHUNK_URL_INSECURE";
  constructor(readonly protocol: string) {
    super(`MIGRATION_CHUNK_URL_INSECURE:${protocol}`);
    this.name = "AgentMigrationInsecureObjectUrlError";
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "[::1]") return true;
  // WHATWG URL normalizes every IPv4 form (decimal, hex, short) to dotted quads.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** The URL to fetch, once it is https (or http to loopback); throws otherwise, the URL itself never in the message. */
export function assertAgentMigrationObjectUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AgentMigrationInsecureObjectUrlError("invalid");
  }
  if (url.protocol === "https:") return raw;
  if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) return raw;
  throw new AgentMigrationInsecureObjectUrlError(url.protocol.replace(/:$/, "") || "unknown");
}
