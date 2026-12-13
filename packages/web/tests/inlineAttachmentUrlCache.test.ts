import assert from "node:assert/strict";
import api from "../src/api/client";
import {
  fetchInlineAttachmentEntries,
  getCachedInlineAttachmentEntry,
  invalidateInlineAttachmentUrl,
  pickAttachmentPreviewUrl,
  refreshInlineAttachmentEntry,
  resetInlineAttachmentUrlCache,
} from "../src/components/message/inlineAttachmentUrlCache";

afterEach(() => {
  resetInlineAttachmentUrlCache();
  vi.restoreAllMocks();
});

test("fetchInlineAttachmentEntries coalesces same-turn mounts into one POST /attachments/urls batch and caches url + thumbnail + raster", async () => {
  const postSpy = vi.spyOn(api, "post").mockResolvedValue({
    data: {
      urls: [
        {
          id: "att-png",
          url: "https://media.raftusercontent.com/v1/a/d/orig.png",
          expiresAt: "2026-12-06T08:00:00.000Z",
          thumbnailUrl: "https://media.raftusercontent.com/v1/a/d/thumb.webp",
        },
        {
          id: "att-svg",
          url: "https://media.raftusercontent.com/v1/a/d/orig.svg",
          expiresAt: "2026-12-06T08:00:00.000Z",
          thumbnailUrl: "https://media.raftusercontent.com/v1/a/d/svg-thumb.webp",
          rasterPreviewUrl: "https://media.raftusercontent.com/v1/a/d/svg-preview.webp",
        },
      ],
    },
  });

  const [first, second] = await Promise.all([
    fetchInlineAttachmentEntries(["att-png"]),
    fetchInlineAttachmentEntries(["att-svg"]),
  ]);

  assert.equal(postSpy.mock.calls.length, 1, "same-turn gallery mounts must coalesce into one batch request");
  assert.deepEqual(
    (postSpy.mock.calls[0]![1] as { attachmentIds: string[] }).attachmentIds.sort(),
    ["att-png", "att-svg"],
  );

  const pngEntry = first.get("att-png");
  const svgEntry = second.get("att-svg");
  assert.equal(pickAttachmentPreviewUrl(pngEntry, { rasterOnly: false }), "https://media.raftusercontent.com/v1/a/d/thumb.webp");
  assert.equal(pickAttachmentPreviewUrl(svgEntry, { rasterOnly: true }), "https://media.raftusercontent.com/v1/a/d/svg-thumb.webp");
  assert.equal(
    pickAttachmentPreviewUrl(svgEntry, { rasterOnly: true, preferRasterPreview: true }),
    "https://media.raftusercontent.com/v1/a/d/svg-preview.webp",
  );
  // Raster-only (SVG/HEIC) NEVER falls back to raw `entry.url`.
  assert.equal(
    pickAttachmentPreviewUrl({ url: "https://media.raftusercontent.com/v1/a/d/orig.svg" }, { rasterOnly: true }),
    null,
  );
  // Normal raster image falls back to `entry.url` when no thumbnail exists.
  assert.equal(
    pickAttachmentPreviewUrl({ url: "https://media.raftusercontent.com/v1/a/d/orig.png" }, { rasterOnly: false }),
    "https://media.raftusercontent.com/v1/a/d/orig.png",
  );

  // Subsequent lookup hits cache without another POST.
  await fetchInlineAttachmentEntries(["att-png", "att-svg"]);
  assert.equal(postSpy.mock.calls.length, 1);
});

test("refreshInlineAttachmentEntry invalidates stale cache and coalesces concurrent 403 thumbnail failures into one batch", async () => {
  const postSpy = vi.spyOn(api, "post")
    .mockResolvedValueOnce({
      data: {
        urls: [
          { id: "a1", url: "https://media.raftusercontent.com/v1/a/d/a1-old.png" },
        ],
      },
    })
    .mockResolvedValueOnce({
      data: {
        urls: [
          {
            id: "a1",
            url: "https://media.raftusercontent.com/v1/a/d/a1-new.png",
            thumbnailUrl: "https://media.raftusercontent.com/v1/a/d/a1-thumb.webp",
          },
          {
            id: "a2",
            url: "https://media.raftusercontent.com/v1/a/d/a2-new.png",
            thumbnailUrl: "https://media.raftusercontent.com/v1/a/d/a2-thumb.webp",
          },
        ],
      },
    });

  // Initial load before async direct-upload thumbnail finished: cached entry has no thumbnailUrl.
  await fetchInlineAttachmentEntries(["a1"]);
  assert.equal(getCachedInlineAttachmentEntry("a1")?.thumbnailUrl, null);

  // Simulates both `hasThumbnail` flip invalidation and concurrent 403 refreshes coalescing within 50ms.
  invalidateInlineAttachmentUrl("a1");
  const [fresh1, fresh2] = await Promise.all([
    refreshInlineAttachmentEntry("a1"),
    refreshInlineAttachmentEntry("a2"),
  ]);

  assert.equal(postSpy.mock.calls.length, 2, "concurrent refreshes must coalesce into a single second batch POST");
  assert.equal(fresh1?.thumbnailUrl, "https://media.raftusercontent.com/v1/a/d/a1-thumb.webp");
  assert.equal(fresh2?.thumbnailUrl, "https://media.raftusercontent.com/v1/a/d/a2-thumb.webp");
});
