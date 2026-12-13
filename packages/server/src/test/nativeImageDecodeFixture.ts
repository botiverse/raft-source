// Tests that decode HEIC through the native thumbnailer
// (services/attachmentImageDecode/nativeThumbnail.ts) on a developer or CI
// host rather than in the server image.
//
// The server image (bookworm: libvips 8.14, libheif 1.15) decodes every HEIC
// up to 64 MP inside the production 512 MiB RLIMIT_DATA. Newer libheif
// (Ubuntu's 1.21 measured: 52 threads on 8 cores, ~570 MB of data mappings
// for a 12 MP iPhone file) reserves more per thread and hangs or segfaults at
// 512 MiB. These tests check the pipeline, not that budget: they raise the
// limit to 4 GiB for their HEIC decodes (or SLOCK_TEST_IMAGE_DECODE_MEMORY_LIMIT_MB,
// e.g. 512 to run them at the production limit inside the server image). The
// production limit is exercised on the real image by
// scripts/ci/check-server-image.sh.
import {
  nativeImageDecodeConfigFromEnv,
  setNativeImageDecodeConfigForTests,
} from "../services/attachmentImageDecode/nativeThumbnail";

export const HOST_SAFE_HEIC_MEMORY_LIMIT_BYTES = (Number(process.env.SLOCK_TEST_IMAGE_DECODE_MEMORY_LIMIT_MB) || 4096) * 1024 * 1024;

/** Raise the decode memory limit for a test; returns the restore function. */
export function useHostSafeHeicMemoryLimit(): () => void {
  setNativeImageDecodeConfigForTests({
    ...nativeImageDecodeConfigFromEnv(),
    memoryLimitBytes: HOST_SAFE_HEIC_MEMORY_LIMIT_BYTES,
  });
  return () => setNativeImageDecodeConfigForTests(null);
}
