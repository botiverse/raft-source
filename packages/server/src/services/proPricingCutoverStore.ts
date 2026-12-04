/**
 * Where a cutover launch keeps its files when it runs as a production one-off
 * task, which keeps no local files (scripts/pro-pricing-cutover.ts `--store`,
 * docs/billing/per-person-pricing.md "Production launcher"): the notice's
 * `notified.json`, the dry run's `report-<sha256>.json` and the apply's
 * `result-<launch time>.json`, under one directory-like URL,
 * `s3://bucket/prefix/` or `file:///abs/dir/`.
 *
 * Only bytes by key, so tests use an in-memory store. S3 is reached with the
 * default AWS credential chain (the task role) and `AWS_REGION`; never the
 * app's attachment storage client or its S3_* settings.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export interface CutoverStore {
  /** The store's URL, ending in `/`: `${url}${key}` names one object. */
  readonly url: string;
  /** The object's bytes, or null when there is none. */
  get(key: string): Promise<Buffer | null>;
  /** Writes the object, replacing any there. */
  put(key: string, bytes: Buffer): Promise<void>;
}

export type CutoverStoreLocation =
  | { kind: "s3"; url: string; bucket: string; prefix: string }
  | { kind: "file"; url: string; dir: string };

const STORE_FORMS = "s3://bucket/prefix/ or file:///absolute/dir/";

/** A `--store` URL, read strictly and given back ending in `/`. */
export function parseCutoverStoreUrl(text: string): CutoverStoreLocation {
  const s3 = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/(.*))?$/.exec(text);
  if (s3) {
    const prefix = s3[2] ? (s3[2].endsWith("/") ? s3[2] : `${s3[2]}/`) : "";
    if (prefix.startsWith("/") || prefix.includes("//")) throw new Error(`--store ${text}: an S3 prefix with an empty part; use ${STORE_FORMS}`);
    return { kind: "s3", url: `s3://${s3[1]}/${prefix}`, bucket: s3[1], prefix };
  }
  if (text.startsWith("file:")) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new Error(`--store ${text} is not a URL; use ${STORE_FORMS}`);
    }
    if (url.host !== "" || url.search || url.hash || !text.startsWith("file:///")) throw new Error(`--store ${text}: a file store is file:///absolute/dir/`);
    const dir = fileURLToPath(url);
    const withSlash = dir.endsWith("/") ? dir : `${dir}/`;
    return { kind: "file", url: pathToFileURL(withSlash).href, dir: withSlash };
  }
  throw new Error(`--store must be ${STORE_FORMS}, not ${text}`);
}

/** Keys are the script's own (`notified.json`, `report-<hex>.json`, ...): never a path. */
function checkKey(key: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) throw new Error(`not a store key: ${key}`);
}

/** The store a `--store` URL names; S3 needs `AWS_REGION` (an ECS task has it) and takes credentials from the default chain. */
export function openCutoverStore(text: string, env: NodeJS.ProcessEnv = process.env): CutoverStore {
  const location = parseCutoverStoreUrl(text);
  if (location.kind === "file") return fileCutoverStore(location);
  if (!env.AWS_REGION) throw new Error(`--store ${location.url} needs AWS_REGION (the task's region)`);
  return s3CutoverStore(location, new S3Client({ region: env.AWS_REGION }));
}

export function fileCutoverStore(location: Extract<CutoverStoreLocation, { kind: "file" }>): CutoverStore {
  return {
    url: location.url,
    async get(key) {
      checkKey(key);
      try {
        return await readFile(join(location.dir, key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async put(key, bytes) {
      checkKey(key);
      await writeFile(join(location.dir, key), bytes);
    },
  };
}

/** Just what the store sends; the real one is an S3Client. */
export interface CutoverS3Client {
  send(command: GetObjectCommand | PutObjectCommand): Promise<unknown>;
}

/**
 * A missing object is null. Without s3:ListBucket on the bucket S3 answers a
 * missing key with AccessDenied, not NoSuchKey: that stops the run like any
 * other error, so the task role needs it (for the optional notified.json).
 */
export function s3CutoverStore(location: Extract<CutoverStoreLocation, { kind: "s3" }>, client: CutoverS3Client): CutoverStore {
  const failed = (doing: string, key: string, error: unknown) => {
    const name = error instanceof Error ? error.name : "error";
    const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
    return new Error(`${doing} ${location.url}${key}: ${name}${status ? ` (HTTP ${status})` : ""}`);
  };
  return {
    url: location.url,
    async get(key) {
      checkKey(key);
      let response: { Body?: { transformToByteArray(): Promise<Uint8Array> } };
      try {
        response = (await client.send(new GetObjectCommand({ Bucket: location.bucket, Key: `${location.prefix}${key}` }))) as typeof response;
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
        if ((error instanceof Error && (error.name === "NoSuchKey" || error.name === "NotFound")) || status === 404) return null;
        throw failed("reading", key, error);
      }
      if (!response.Body) throw new Error(`reading ${location.url}${key}: S3 returned no body`);
      return Buffer.from(await response.Body.transformToByteArray());
    },
    async put(key, bytes) {
      checkKey(key);
      try {
        await client.send(new PutObjectCommand({ Bucket: location.bucket, Key: `${location.prefix}${key}`, Body: bytes, ContentType: "application/json" }));
      } catch (error) {
        throw failed("writing", key, error);
      }
    },
  };
}
