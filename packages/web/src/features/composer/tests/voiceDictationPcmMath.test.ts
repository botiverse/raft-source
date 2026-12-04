import assert from "node:assert/strict";
import {
  downmixToMono,
  float32ToInt16Sample,
  Pcm16Resampler,
  VOICE_DICTATION_CHUNK_SAMPLES,
  VOICE_DICTATION_SAMPLE_RATE,
} from "../voiceDictationPcmMath";

function decodeLeInt16(buffer: ArrayBuffer): number[] {
  const view = new DataView(buffer);
  const out: number[] = [];
  for (let i = 0; i < buffer.byteLength; i += 2) {
    out.push(view.getInt16(i, true));
  }
  return out;
}

test("float32ToInt16Sample clamps bounds, handles NaN, and maps full signed 16-bit range", () => {
  assert.equal(float32ToInt16Sample(0), 0);
  assert.equal(float32ToInt16Sample(1), 32767);
  assert.equal(float32ToInt16Sample(1.5), 32767);
  assert.equal(float32ToInt16Sample(-1), -32768);
  assert.equal(float32ToInt16Sample(-2), -32768);
  assert.equal(float32ToInt16Sample(Number.NaN), 0);
  assert.equal(float32ToInt16Sample(Number.POSITIVE_INFINITY), 0);
});

test("downmixToMono averages stereo channels and passes mono through without copying", () => {
  const mono = new Float32Array([0.25, -0.5]);
  assert.equal(downmixToMono([mono]), mono);

  const left = new Float32Array([1, -0.5, 0]);
  const right = new Float32Array([0, 0.5, -1]);
  const mixed = downmixToMono([left, right]);
  assert.deepEqual([...mixed], [0.5, 0, -0.5]);
});

test("Pcm16Resampler downsamples 48 kHz -> 16 kHz across 128-sample quanta with exact sample count and LE encoding", () => {
  const resampler = new Pcm16Resampler(48_000, VOICE_DICTATION_SAMPLE_RATE, VOICE_DICTATION_CHUNK_SAMPLES);
  // 1 second of 48 kHz audio = 375 quanta of 128 samples -> exactly 16,000 samples = 10 chunks of 1,600 samples.
  const chunks = [];
  for (let q = 0; q < 375; q += 1) {
    const frame = new Float32Array(128).fill(0.5);
    chunks.push(...resampler.push([frame]));
  }
  const tail = resampler.flush();
  assert.equal(tail, null);
  assert.equal(chunks.length, 10);

  let totalSamples = 0;
  for (const chunk of chunks) {
    assert.equal(chunk.sampleCount, 1600);
    assert.equal(chunk.pcm16.byteLength, 3200);
    assert.ok(Math.abs(chunk.rms - 0.5) < 1e-4, `expected rms ~0.5, got ${chunk.rms}`);
    const decoded = decodeLeInt16(chunk.pcm16);
    assert.equal(decoded[0], Math.round(0.5 * 32767));
    totalSamples += decoded.length;
  }
  assert.equal(totalSamples, 16_000);
});

test("Pcm16Resampler downsamples non-integer 44.1 kHz -> 16 kHz over 1 second without drift", () => {
  const resampler = new Pcm16Resampler(44_100, VOICE_DICTATION_SAMPLE_RATE, 400);
  // Feed 44,100 samples in 128-sample render quanta (plus final 68-sample slice).
  const fullAudio = new Float32Array(44_100);
  for (let i = 0; i < fullAudio.length; i += 1) {
    // 440 Hz sine wave
    fullAudio[i] = Math.sin((2 * Math.PI * 440 * i) / 44_100) * 0.6;
  }

  let totalSamples = 0;
  for (let offset = 0; offset < fullAudio.length; offset += 128) {
    const slice = fullAudio.subarray(offset, Math.min(offset + 128, fullAudio.length));
    for (const chunk of resampler.push([slice])) {
      totalSamples += chunk.sampleCount;
    }
  }
  const tail = resampler.flush();
  if (tail) totalSamples += tail.sampleCount;

  // Exactly 16,000 samples (±1 rounding at final tail boundary).
  assert.ok(Math.abs(totalSamples - 16_000) <= 1, `expected ~16000 samples, got ${totalSamples}`);
});

test("Pcm16Resampler passes native 16 kHz through directly and flushes trailing partial chunk", () => {
  const resampler = new Pcm16Resampler(16_000, 16_000, 100);
  const first = new Float32Array(120).fill(-0.25);
  const emitted = resampler.push([first]);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.sampleCount, 100);

  const tail = resampler.flush();
  assert.ok(tail !== null);
  assert.equal(tail.sampleCount, 20);
  assert.equal(tail.pcm16.byteLength, 40);
  const decoded = decodeLeInt16(tail.pcm16);
  assert.equal(decoded[0], Math.round(-0.25 * 32768));
  assert.equal(resampler.flush(), null);
});

test("Pcm16Resampler upsamples 8 kHz -> 16 kHz smoothly via linear interpolation", () => {
  const resampler = new Pcm16Resampler(8_000, 16_000, 10);
  // Ramp from 0 to 0.5 across 6 samples -> interpolated output stays monotonic in [0, 0.5].
  const ramp = new Float32Array([0, 0.1, 0.2, 0.3, 0.4, 0.5]);
  const chunks = resampler.push([ramp]);
  assert.equal(chunks.length, 1);
  const samples = decodeLeInt16(chunks[0]!.pcm16);
  assert.equal(samples.length, 10);
  for (let i = 1; i < samples.length; i += 1) {
    assert.ok(samples[i]! >= samples[i - 1]!, `expected monotonic ramp at ${i}: ${samples}`);
  }
});
