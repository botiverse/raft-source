import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "vitest";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { fileCutoverStore, openCutoverStore, parseCutoverStoreUrl, s3CutoverStore } from "./proPricingCutoverStore";

// Where a production cutover launch keeps notified.json, its report and its
// result (task #proj-commercial:#35): bytes by key under one URL.
test("a store URL is s3://bucket/prefix/ or file:///absolute/dir/, given back ending in /", () => {
  assert.deepEqual(parseCutoverStoreUrl("s3://raft-ops/cutover"), { kind: "s3", url: "s3://raft-ops/cutover/", bucket: "raft-ops", prefix: "cutover/" });
  assert.deepEqual(parseCutoverStoreUrl("s3://raft-ops/cutover/2026-12-14/"), { kind: "s3", url: "s3://raft-ops/cutover/2026-12-14/", bucket: "raft-ops", prefix: "cutover/2026-12-14/" });
  assert.deepEqual(parseCutoverStoreUrl("s3://raft-ops"), { kind: "s3", url: "s3://raft-ops/", bucket: "raft-ops", prefix: "" });
  assert.deepEqual(parseCutoverStoreUrl("file:///var/tmp/cutover"), { kind: "file", url: "file:///var/tmp/cutover/", dir: "/var/tmp/cutover/" });
  for (const bad of ["https://raft-ops/x/", "s3://", "s3://ab", "s3://Raft-Ops/x/", "s3://raft-ops//x/", "s3://raft-ops/x//y/", "file://host/var/tmp/", "file:relative", "file:///var/tmp/?x=1", "/var/tmp/cutover", "cutover"]) {
    assert.throws(() => parseCutoverStoreUrl(bad), /--store/, bad);
  }
});

test("an S3 store takes its region from AWS_REGION and refuses without it; a file store needs none", () => {
  assert.throws(() => openCutoverStore("s3://raft-ops/cutover/", {}), /--store s3:\/\/raft-ops\/cutover\/ needs AWS_REGION/);
  assert.equal(openCutoverStore("s3://raft-ops/cutover/", { AWS_REGION: "us-east-1" }).url, "s3://raft-ops/cutover/");
  assert.equal(openCutoverStore("file:///var/tmp/cutover/", {}).url, "file:///var/tmp/cutover/");
});

function fakeS3(answer: (command: GetObjectCommand | PutObjectCommand) => unknown) {
  const sent: Array<GetObjectCommand | PutObjectCommand> = [];
  return {
    sent,
    client: {
      send: async (command: GetObjectCommand | PutObjectCommand) => {
        sent.push(command);
        return answer(command);
      },
    },
  };
}

const s3Error = (name: string, status: number) => Object.assign(new Error(`${name}: details S3 gave`), { name, $metadata: { httpStatusCode: status } });

test("an S3 store gets and puts the key under its prefix; a missing object is null, any other error stops with where it was", async () => {
  const location = parseCutoverStoreUrl("s3://raft-ops/cutover/");
  if (location.kind !== "s3") throw new Error("s3 expected");
  const objects = new Map<string, Buffer>([["cutover/report-abc.json", Buffer.from("{}\n")]]);
  const s3 = fakeS3((command) => {
    const key = command.input.Key!;
    if (command instanceof PutObjectCommand) {
      objects.set(key, command.input.Body as Buffer);
      return {};
    }
    if (key === "cutover/denied.json") throw s3Error("AccessDenied", 403);
    if (key === "cutover/gone.json") throw s3Error("NotFound", 404);
    const body = objects.get(key);
    if (!body) throw s3Error("NoSuchKey", 404);
    return { Body: { transformToByteArray: async () => new Uint8Array(body) } };
  });
  const store = s3CutoverStore(location, s3.client);
  assert.equal((await store.get("report-abc.json"))?.toString("utf8"), "{}\n");
  assert.equal(await store.get("notified.json"), null);
  assert.equal(await store.get("gone.json"), null);
  await assert.rejects(store.get("denied.json"), (error: Error) => {
    assert.equal(error.message, "reading s3://raft-ops/cutover/denied.json: AccessDenied (HTTP 403)");
    return true;
  });
  await store.put("result-2026-12-14T00-10-00.000Z.json", Buffer.from('{"kind":"apply"}\n'));
  const put = s3.sent.at(-1)!;
  assert.ok(put instanceof PutObjectCommand);
  assert.deepEqual([put.input.Bucket, put.input.Key, put.input.ContentType], ["raft-ops", "cutover/result-2026-12-14T00-10-00.000Z.json", "application/json"]);
  assert.equal(objects.get("cutover/result-2026-12-14T00-10-00.000Z.json")?.toString("utf8"), '{"kind":"apply"}\n');
  assert.ok(s3.sent.every((command) => command.input.Bucket === "raft-ops"));
  await assert.rejects(store.get("../other/notified.json"), /not a store key/);
});

test("a file store reads and writes in its directory; a missing file is null", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutover-store-"));
  try {
    const location = parseCutoverStoreUrl(pathToFileURL(dir).href);
    if (location.kind !== "file") throw new Error("file expected");
    const store = fileCutoverStore(location);
    assert.equal(await store.get("notified.json"), null);
    await store.put("report-abc.json", Buffer.from("{}\n"));
    assert.equal((await store.get("report-abc.json"))?.toString("utf8"), "{}\n");
    assert.equal(await readFile(join(dir, "report-abc.json"), "utf8"), "{}\n");
    await assert.rejects(store.put("../escape.json", Buffer.from("x")), /not a store key/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
