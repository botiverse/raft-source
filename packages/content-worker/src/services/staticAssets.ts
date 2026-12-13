/**
 * Fixed build-time assets served on each Artifact's own content origin under
 * `/_raft/static/` (#proj-workspace:#418): the pinned `pdf.js` viewer bundle
 * (`/_raft/static/pdfjs@<version>-legacy/…`) and Raft's Markdown fonts
 * (`/_raft/static/fonts/<sha256_16>/<file>`).
 *
 * Like Porthole's `/__porthole/lib/` (P079), these files carry zero user or
 * Artifact bytes and are identical for every visitor: they ask for no ticket,
 * touch neither D1 nor Raft's `authorize` nor R2, and answer `public,
 * max-age=31536000, immutable` so browsers and iOS/macOS WebViews reuse them
 * across frame reopens instead of re-downloading ~1.8 MB of `pdf.js` under each
 * one-time ticket's sealed `/__porthole/f/<sealed>/` prefix.
 *
 * Non-script files carry `default-src 'none'; sandbox` (Porthole P081); `.mjs`
 * modules omit it so Dedicated Workers (`pdf.worker.min.mjs`) inherit the
 * served page's CSP cleanly. Every served file-set page (`/__porthole/f/` in
 * its CSP) opens these two path-scoped prefixes on its own origin only — never
 * `'self'` and never another origin.
 */
import { MARKDOWN_FONTS_DIR, MARKDOWN_FONT_FACES, MARKDOWN_STATIC_FONTS_DIR, markdownStaticFontPath } from "../markdown";
import { markdownFontFiles } from "./markdownFonts";
import { PDFJS_STATIC_DIR, pdfViewerFiles } from "./pdfViewer";

export const STATIC_ASSET_PREFIX = "/_raft/static/";

const INERT_FILE_CSP = "default-src 'none'; sandbox";

type StaticEntry = {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly contentType: string;
  readonly script: boolean;
};

let fontEntries: ReadonlyMap<string, StaticEntry> | null = null;

function staticFontEntries(): ReadonlyMap<string, StaticEntry> {
  if (fontEntries === null) {
    const raw = markdownFontFiles();
    fontEntries = new Map(
      MARKDOWN_FONT_FACES.flatMap((face) => {
        const found = raw.get(`${MARKDOWN_FONTS_DIR}${face.file}`);
        return found
          ? [[markdownStaticFontPath(face), { bytes: found.bytes, sha256: found.sha256, contentType: "font/woff2", script: false }]]
          : [];
      }),
    );
  }
  return fontEntries;
}

function pdfjsContentType(path: string): { contentType: string; script: boolean } {
  if (path.endsWith(".mjs")) return { contentType: "text/javascript; charset=utf-8", script: true };
  if (path.endsWith(".wasm")) return { contentType: "application/wasm", script: false };
  if (path.endsWith(".ttf")) return { contentType: "font/ttf", script: false };
  if (/(?:^|\/)LICENSE(?:$|[-_])/.test(path)) return { contentType: "text/plain; charset=utf-8", script: false };
  return { contentType: "application/octet-stream", script: false };
}

function lookupStaticEntry(pathname: string): StaticEntry | null {
  if (pathname.startsWith(MARKDOWN_STATIC_FONTS_DIR)) {
    return staticFontEntries().get(pathname) ?? null;
  }
  if (pathname.startsWith(PDFJS_STATIC_DIR)) {
    const rel = pathname.slice(PDFJS_STATIC_DIR.length);
    const found = pdfViewerFiles().get(rel);
    if (!found) return null;
    const { contentType, script } = pdfjsContentType(rel);
    return { bytes: found.bytes, sha256: found.sha256, contentType, script };
  }
  return null;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header
    .split(",")
    .map((part) => part.trim())
    .some((candidate) => candidate === "*" || candidate === etag || candidate === `W/${etag}`);
}

/**
 * Answers a request under `/_raft/static/` on a valid Artifact content origin:
 * 200/304 for a known fixed asset, 405 outside GET/HEAD, and 404 otherwise.
 */
export function serveStaticContentAsset(request: Request): Response {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response(JSON.stringify({ error: { code: "method", message: "GET or HEAD here" } }), {
      status: 405,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow",
        "content-security-policy": INERT_FILE_CSP,
      },
    });
  }
  const { pathname } = new URL(request.url);
  const entry = lookupStaticEntry(pathname);
  if (!entry) {
    return new Response(method === "HEAD" ? null : JSON.stringify({ error: { code: "not-found", message: "Not found" } }), {
      status: 404,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow",
        "content-security-policy": INERT_FILE_CSP,
      },
    });
  }
  const etag = `"${entry.sha256}"`;
  const commonHeaders: Record<string, string> = {
    "cache-control": "public, max-age=31536000, immutable",
    etag,
    "cross-origin-resource-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, nofollow",
    ...(entry.script ? {} : { "content-security-policy": INERT_FILE_CSP }),
  };
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: commonHeaders });
  }
  return new Response(method === "HEAD" ? null : new Uint8Array(entry.bytes), {
    status: 200,
    headers: { "content-type": entry.contentType, ...commonHeaders },
  });
}

/**
 * Opens the Artifact's own `/_raft/static/pdfjs@<version>-legacy/` and
 * `/_raft/static/fonts/` prefixes on served file-set documents (those whose
 * Porthole CSP opens `${origin}/__porthole/f/`), uniformly across HTML,
 * Markdown, and PDF viewer pages so every framed kind shares one policy shape
 * and `'self'` stays absent.
 */
export function withStaticAssetCsp(response: Response, origin: string): Response {
  const csp = response.headers.get("content-security-policy");
  if (!csp || !csp.includes(`${origin}/__porthole/f/`)) return response;
  const pdfjsSource = `${origin}${PDFJS_STATIC_DIR}`;
  const fontsSource = `${origin}${MARKDOWN_STATIC_FONTS_DIR}`;
  const updated = csp
    .split(";")
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((directive) => {
      const [name] = directive.split(/\s+/, 1);
      if (name === "script-src" || name === "worker-src" || name === "connect-src") {
        return `${directive} ${pdfjsSource}`;
      }
      if (name === "font-src") {
        return `${directive} ${fontsSource} ${pdfjsSource}standard_fonts/`;
      }
      return directive;
    })
    .join("; ");
  const headers = new Headers(response.headers);
  headers.set("content-security-policy", updated);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
