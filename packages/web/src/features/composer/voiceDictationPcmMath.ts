// Pure 16 kHz PCM16 LE mono resampling & chunking used by the voice dictation
// AudioWorklet (`workers/voiceDictationPcm.worklet.ts`) and verified directly
// in unit tests without requiring a browser AudioContext.

/** holt-live `/v1/stream` expects 16 kHz signed 16-bit little-endian mono PCM. */
export const VOICE_DICTATION_SAMPLE_RATE = 16_000;

/** 100 ms per wire frame at 16 kHz = 1,600 samples = 3,200 bytes. */
export const VOICE_DICTATION_CHUNK_SAMPLES = 1_600;

/** AudioWorkletProcessor registry name shared by the worklet and mic capture. */
export const VOICE_DICTATION_WORKLET_PROCESSOR_NAME = "voice-dictation-pcm";

export interface VoiceDictationAudioChunk {
  /** Signed 16-bit little-endian mono PCM bytes. */
  pcm16: ArrayBuffer;
  /** Normalized root-mean-square audio level in [0, 1] for level meters. */
  rms: number;
  /** Number of 16 kHz mono samples encoded in `pcm16`. */
  sampleCount: number;
}

/** Clamp a floating-point PCM sample in [-1, 1] and convert to signed 16-bit int. */
export function float32ToInt16Sample(sample: number): number {
  if (!Number.isFinite(sample)) return 0;
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

/** Downmix 1..N input channels to mono Float32Array. Returns the first channel directly when already mono. */
export function downmixToMono(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  const first = channels[0]!;
  if (channels.length === 1) return first;
  const length = first.length;
  const out = new Float32Array(length);
  const inv = 1 / channels.length;
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels.length; ch += 1) {
      sum += channels[ch]?.[i] ?? 0;
    }
    out[i] = sum * inv;
  }
  return out;
}

/**
 * Stateful streaming resampler & PCM16 LE chunker.
 *
 * - Downsampling (e.g. 48 kHz or 44.1 kHz -> 16 kHz): integrates input energy
 *   across the exact fractional window `[pos, pos + ratio)` (box-filter
 *   anti-aliasing) while carrying fractional remainder across arbitrary
 *   AudioWorklet 128-sample quanta with zero drift.
 * - Native 16 kHz: direct copy with zero interpolation distortion.
 * - Upsampling (rare, e.g. 8 kHz -> 16 kHz): linear interpolation.
 */
export class Pcm16Resampler {
  private readonly ratio: number;
  private readonly chunkSamples: number;
  private carry = new Float32Array(0);
  private readPos = 0;
  private pendingInt16: Int16Array;
  private pendingCount = 0;
  private pendingSumSquares = 0;

  constructor(
    sourceSampleRate: number,
    targetSampleRate: number = VOICE_DICTATION_SAMPLE_RATE,
    chunkSamples: number = VOICE_DICTATION_CHUNK_SAMPLES,
  ) {
    if (!Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) {
      throw new RangeError(`Invalid sourceSampleRate: ${sourceSampleRate}`);
    }
    if (!Number.isFinite(targetSampleRate) || targetSampleRate <= 0) {
      throw new RangeError(`Invalid targetSampleRate: ${targetSampleRate}`);
    }
    if (!Number.isInteger(chunkSamples) || chunkSamples <= 0) {
      throw new RangeError(`Invalid chunkSamples: ${chunkSamples}`);
    }
    this.ratio = sourceSampleRate / targetSampleRate;
    this.chunkSamples = chunkSamples;
    this.pendingInt16 = new Int16Array(chunkSamples);
  }

  /** Feed one render quantum of 1..N Float32 channels and receive any full PCM16 LE chunks. */
  push(channels: readonly Float32Array[]): VoiceDictationAudioChunk[] {
    const mono = downmixToMono(channels);
    if (mono.length === 0) return [];
    const emitted: VoiceDictationAudioChunk[] = [];

    if (this.ratio === 1) {
      for (let i = 0; i < mono.length; i += 1) {
        this.appendOutputSample(mono[i]!, emitted);
      }
      return emitted;
    }

    const input = this.concatCarry(mono);
    if (this.ratio > 1) {
      // Exact fractional window averaging over [pos, pos + ratio)
      let pos = this.readPos;
      while (pos + this.ratio <= input.length) {
        const end = pos + this.ratio;
        let acc = 0;
        let cursor = pos;
        while (cursor < end) {
          const idx = Math.floor(cursor);
          const nextBoundary = Math.min(end, idx + 1);
          const weight = nextBoundary - cursor;
          acc += (input[idx] ?? 0) * weight;
          cursor = nextBoundary;
        }
        this.appendOutputSample(acc / this.ratio, emitted);
        pos = end;
      }
      const consumedWhole = Math.floor(pos);
      this.carry = input.slice(consumedWhole);
      this.readPos = pos - consumedWhole;
    } else {
      // Upsampling: linear interpolation across adjacent samples
      let pos = this.readPos;
      while (pos + 1 < input.length) {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const a = input[idx] ?? 0;
        const b = input[idx + 1] ?? a;
        this.appendOutputSample(a + (b - a) * frac, emitted);
        pos += this.ratio;
      }
      const consumedWhole = Math.floor(pos);
      this.carry = input.slice(consumedWhole);
      this.readPos = pos - consumedWhole;
    }

    return emitted;
  }

  /** Emit any remaining partial chunk when stopping capture so trailing speech is never truncated. */
  flush(): VoiceDictationAudioChunk | null {
    if (this.carry.length > 0 && this.ratio > 1 && this.readPos < this.carry.length) {
      const remaining = this.carry.length - this.readPos;
      if (remaining >= this.ratio * 0.5) {
        let acc = 0;
        let cursor = this.readPos;
        while (cursor < this.carry.length) {
          const idx = Math.floor(cursor);
          const next = Math.min(this.carry.length, idx + 1);
          acc += (this.carry[idx] ?? 0) * (next - cursor);
          cursor = next;
        }
        this.recordSample(acc / remaining);
      }
    }
    this.carry = new Float32Array(0);
    this.readPos = 0;

    if (this.pendingCount === 0) return null;
    return this.drainPendingChunk();
  }

  private concatCarry(mono: Float32Array): Float32Array {
    if (this.carry.length === 0) return mono;
    const combined = new Float32Array(this.carry.length + mono.length);
    combined.set(this.carry, 0);
    combined.set(mono, this.carry.length);
    return combined;
  }

  private appendOutputSample(sample: number, out: VoiceDictationAudioChunk[]): void {
    this.recordSample(sample);
    if (this.pendingCount >= this.chunkSamples) {
      out.push(this.drainPendingChunk());
    }
  }

  private recordSample(sample: number): void {
    const clamped = Number.isFinite(sample) ? (sample < -1 ? -1 : sample > 1 ? 1 : sample) : 0;
    this.pendingInt16[this.pendingCount] = float32ToInt16Sample(clamped);
    this.pendingSumSquares += clamped * clamped;
    this.pendingCount += 1;
  }

  private drainPendingChunk(): VoiceDictationAudioChunk {
    const count = this.pendingCount;
    const buffer = new ArrayBuffer(count * 2);
    const view = new DataView(buffer);
    for (let i = 0; i < count; i += 1) {
      view.setInt16(i * 2, this.pendingInt16[i]!, true);
    }
    const rms = count > 0 ? Math.min(1, Math.sqrt(this.pendingSumSquares / count)) : 0;
    this.pendingCount = 0;
    this.pendingSumSquares = 0;
    return { pcm16: buffer, rms, sampleCount: count };
  }
}
