// Same-origin bundled AudioWorkletProcessor for composer voice dictation
// (#raft-feature-flag:#24). Loaded via `audioWorklet.addModule(url)` so it
// satisfies `script-src 'self'` CSP on both Web and Raft Desktop (`app://raft`)
// without Blob or data: URLs.
import {
  Pcm16Resampler,
  VOICE_DICTATION_CHUNK_SAMPLES,
  VOICE_DICTATION_SAMPLE_RATE,
  VOICE_DICTATION_WORKLET_PROCESSOR_NAME,
} from "../features/composer/voiceDictationPcmMath";

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor,
): void;

declare const sampleRate: number;

interface WorkletProcessorOptions {
  targetSampleRate?: number;
  chunkSamples?: number;
}

class VoiceDictationPcmProcessor extends AudioWorkletProcessor {
  private readonly resampler: Pcm16Resampler;
  private stopped = false;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    const opts = (options?.processorOptions ?? {}) as WorkletProcessorOptions;
    this.resampler = new Pcm16Resampler(
      sampleRate,
      opts.targetSampleRate ?? VOICE_DICTATION_SAMPLE_RATE,
      opts.chunkSamples ?? VOICE_DICTATION_CHUNK_SAMPLES,
    );
    this.port.onmessage = (event: MessageEvent<{ type?: string }>) => {
      if (event.data?.type === "stop") {
        this.stopped = true;
        return;
      }
      if (event.data?.type === "flush") {
        this.stopped = true;
        const tail = this.resampler.flush();
        if (tail) {
          this.port.postMessage(
            { type: "chunk", pcm16: tail.pcm16, rms: tail.rms, sampleCount: tail.sampleCount },
            [tail.pcm16],
          );
        }
        this.port.postMessage({ type: "flushed" });
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped) return false;
    const inputChannels = inputs[0];
    if (!inputChannels || inputChannels.length === 0) return true;
    const chunks = this.resampler.push(inputChannels);
    for (const chunk of chunks) {
      this.port.postMessage(
        { type: "chunk", pcm16: chunk.pcm16, rms: chunk.rms, sampleCount: chunk.sampleCount },
        [chunk.pcm16],
      );
    }
    return true;
  }
}

registerProcessor(VOICE_DICTATION_WORKLET_PROCESSOR_NAME, VoiceDictationPcmProcessor);
