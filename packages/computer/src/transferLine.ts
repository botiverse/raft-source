// One download as a single diagnostic line, the installer's format
// (raft-computer-installer#91 `candidateDownload`, from k-carrier's
// TransferReport): `cf-ray <id>, HTTP <status>, <n> bytes received, <t> ms`,
// `no cf-ray, HTTP <status>, ...`, or `no response, <n> bytes received, <t> ms`.
// The status and cf-ray are the final response's, after redirects. No URL or
// location: the line is safe to send as telemetry.

const CF_RAY = /^[0-9A-Za-z-]{1,64}$/u;

export function transferLine(input: { status: number | null; cfRay: string | null; bytes: number; elapsedMs: number }): string {
  const tail = `${input.bytes} bytes received, ${Math.max(0, Math.round(input.elapsedMs))} ms`;
  if (input.status === null) return `no response, ${tail}`;
  const ray = input.cfRay && CF_RAY.test(input.cfRay) ? `cf-ray ${input.cfRay}` : "no cf-ray";
  return `${ray}, HTTP ${input.status}, ${tail}`;
}
