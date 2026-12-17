// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/processors/gstreamer/pipeline_source.py

/**
 * GStreamer pipeline source integration for Pipecat.
 *
 * DIVERGENCE: GStreamer has no edge-compatible JS equivalent (upstream uses the
 * PyGObject `gi` bindings). The processor is written against the small
 * {@link GstBinding} interface below, which mirrors the `Gst` calls upstream
 * makes. Pass a binding through `GStreamerPipelineSourceOptions.gst`; the
 * default binding is a stub that throws "not ported yet".
 */

import {
  CancelFrame,
  EndFrame,
  type Frame,
  OutputAudioRawFrame,
  OutputImageRawFrame,
  StartFrame,
  SystemFrame,
} from "@pipedog/core/frames/frames";
import {
  type FrameDirection,
  FrameProcessor,
  type FrameProcessorOptions,
  type FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { logger } from "@pipedog/core/utils/logger";

/** A GStreamer pad. */
export interface GstPad {
  /** The caps currently set on the pad, as a string (`Gst.Caps.to_string()`). */
  getCurrentCapsString(): string;
  /** Link this pad to a sink pad. */
  link(sink: GstPad): void;
}

/** A GStreamer element (or bin). */
export interface GstElement {
  setProperty(name: string, value: unknown): void;
  /** Connect to a signal, e.g. `pad-added` or `new-sample`. */
  connect(signal: string, callback: (...args: any[]) => unknown): void;
  link(other: GstElement): void;
  syncStateWithParent(): void;
  getStaticPad(name: string): GstPad;
}

/** A sample pulled from an appsink; `read()` returns a copy of the mapped buffer bytes. */
export interface GstSample {
  read(): Uint8Array;
}

/** A GStreamer appsink element. */
export interface GstAppSink extends GstElement {
  /** Pull the next sample (`appsink.pull_sample()`). */
  pullSample(): GstSample;
}

/** A GStreamer bus message. */
export interface GstMessage {
  /** True when the message is of type `Gst.MessageType.ERROR`. */
  isError(): boolean;
  /** `message.parse_error()`. */
  parseError(): { error: string; debug: string };
}

/** The pipeline element (`Gst.Pipeline`). */
export interface GstPipeline {
  add(element: GstElement): void;
  /** Set the pipeline state; `"PLAYING"` or `"NULL"`. */
  setState(state: "PLAYING" | "NULL"): void;
  /** Watch the pipeline bus; the callback receives each message. */
  addBusWatch(callback: (message: GstMessage) => unknown): void;
}

/** The subset of the `Gst` module that GStreamerPipelineSource uses. */
export interface GstBinding {
  /** `Gst.init()`. */
  init(): void;
  /** `Gst.Pipeline.new(name)`. */
  createPipeline(name: string): GstPipeline;
  /** `Gst.parse_bin_from_description(description, True)`. */
  parseBinFromDescription(description: string, ghostUnlinkedPads: boolean): GstElement;
  /** `Gst.ElementFactory.make(factory, None)`. */
  makeElement(factory: string): GstElement;
  /** `Gst.ElementFactory.make("appsink", None)`. */
  makeAppSink(): GstAppSink;
  /** `Gst.Caps.from_string(caps)`, in the form property values accept. */
  capsFromString(caps: string): unknown;
}

/** Default binding: GStreamer is not available in JS yet. */
const stubBinding: GstBinding = {
  init() {
    throw new Error(
      "GStreamerPipelineSource: not ported yet (no GStreamer binding; pass one via the `gst` option)",
    );
  },
  createPipeline() {
    throw new Error("GStreamerPipelineSource: not ported yet");
  },
  parseBinFromDescription() {
    throw new Error("GStreamerPipelineSource: not ported yet");
  },
  makeElement() {
    throw new Error("GStreamerPipelineSource: not ported yet");
  },
  makeAppSink() {
    throw new Error("GStreamerPipelineSource: not ported yet");
  },
  capsFromString() {
    throw new Error("GStreamerPipelineSource: not ported yet");
  },
};

export interface OutputParamsOptions {
  videoWidth?: number;
  videoHeight?: number;
  audioSampleRate?: number | null;
  audioChannels?: number;
  clockSync?: boolean;
}

/**
 * Output configuration parameters for GStreamer pipeline.
 *
 * - `videoWidth`: width of output video frames in pixels.
 * - `videoHeight`: height of output video frames in pixels.
 * - `audioSampleRate`: sample rate for audio output. If null, uses frame sample rate.
 * - `audioChannels`: number of audio channels for output.
 * - `clockSync`: whether to synchronize output with pipeline clock.
 */
export class OutputParams {
  videoWidth: number;
  videoHeight: number;
  audioSampleRate: number | null;
  audioChannels: number;
  clockSync: boolean;

  constructor(options: OutputParamsOptions = {}) {
    this.videoWidth = options.videoWidth ?? 1280;
    this.videoHeight = options.videoHeight ?? 720;
    this.audioSampleRate = options.audioSampleRate ?? null;
    this.audioChannels = options.audioChannels ?? 1;
    this.clockSync = options.clockSync ?? true;
  }
}

export interface GStreamerPipelineSourceOptions extends FrameProcessorOptions {
  /** GStreamer pipeline description string for the source. */
  pipeline: string;
  /** Output configuration parameters. If null, uses defaults. */
  outParams?: OutputParams | null;
  /** The GStreamer binding to drive (pipedog only; see the module docs). */
  gst?: GstBinding;
}

/**
 * A frame processor that uses GStreamer pipelines as media sources.
 *
 * This processor creates and manages GStreamer pipelines to generate audio and video
 * output frames. It handles pipeline lifecycle, decoding, format conversion, and
 * frame generation with configurable output parameters.
 */
export class GStreamerPipelineSource extends FrameProcessor {
  static OutputParams = OutputParams;

  #outParams: OutputParams;
  #sampleRate = 0;
  #gst: GstBinding;
  #player: GstPipeline | null;

  /**
   * Initialize the GStreamer pipeline source.
   */
  constructor(options: GStreamerPipelineSourceOptions) {
    super(options);

    this.#outParams = options.outParams ?? new OutputParams();
    this.#gst = options.gst ?? stubBinding;

    this.#gst.init();

    this.#player = this.#gst.createPipeline("player");

    const source = this.#gst.parseBinFromDescription(options.pipeline, true);

    const decodebin = this.#gst.makeElement("decodebin");
    decodebin.connect("pad-added", (_decodebin: GstElement, pad: GstPad) =>
      this.#decodebinCallback(_decodebin, pad),
    );

    this.#player.add(source);
    this.#player.add(decodebin);
    source.link(decodebin);

    this.#player.addBusWatch((message) => this.#onGstreamerMessage(message));
  }

  /** Set up the source. */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    this.#sampleRate = this.#outParams.audioSampleRate || setup.audioOutSampleRate;
  }

  /** Release the GStreamer pipeline. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    this.#close();
  }

  /** Process incoming frames and manage GStreamer pipeline lifecycle. */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    // Specific system frames
    if (frame instanceof StartFrame) {
      // Push StartFrame before start(), because we want StartFrame to be
      // processed by every processor before any other frame is processed.
      await this.pushFrame(frame, direction);
      await this.#start(frame);
    } else if (frame instanceof CancelFrame) {
      await this.#cancel(frame);
      await this.pushFrame(frame, direction);
    } else if (frame instanceof SystemFrame) {
      // All other system frames
      await this.pushFrame(frame, direction);
    } else if (frame instanceof EndFrame) {
      // Control frames
      // Push EndFrame before stop(), because stop() waits on the task to
      // finish and the task finishes when EndFrame is processed.
      await this.pushFrame(frame, direction);
      await this.#stop(frame);
    } else {
      // Other frames
      await this.pushFrame(frame, direction);
    }
  }

  /** Start the GStreamer pipeline. */
  async #start(_frame: StartFrame): Promise<void> {
    if (this.#player === null) throw new Error("GStreamer pipeline already released");
    this.#player.setState("PLAYING");
  }

  /** Stop the GStreamer pipeline. */
  async #stop(_frame: EndFrame): Promise<void> {
    this.#close();
  }

  /** Cancel the GStreamer pipeline. */
  async #cancel(_frame: CancelFrame): Promise<void> {
    this.#close();
  }

  /** Release the GStreamer pipeline. Idempotent. */
  #close(): void {
    if (this.#player !== null) {
      this.#player.setState("NULL");
      this.#player = null;
    }
  }

  //
  // GStreamer
  //

  /** Handle GStreamer bus messages. */
  #onGstreamerMessage(message: GstMessage): boolean {
    if (message.isError()) {
      const { error, debug } = message.parseError();
      logger.error(`${this} error: ${error} : ${debug}`);
    }
    return true;
  }

  /** Handle new pads from decodebin element. */
  #decodebinCallback(_decodebin: GstElement, pad: GstPad): void {
    const capsString = pad.getCurrentCapsString();
    if (capsString.startsWith("audio")) {
      this.#decodebinAudio(pad);
    } else if (capsString.startsWith("video")) {
      this.#decodebinVideo(pad);
    }
  }

  /** Set up audio processing pipeline from decoded audio pad. */
  #decodebinAudio(pad: GstPad): void {
    if (this.#player === null) throw new Error("GStreamer pipeline already released");
    const gst = this.#gst;
    const queueAudio = gst.makeElement("queue");
    const audioconvert = gst.makeElement("audioconvert");
    const audioresample = gst.makeElement("audioresample");
    const audiocapsfilter = gst.makeElement("capsfilter");
    const audiocaps = gst.capsFromString(
      `audio/x-raw,format=S16LE,rate=${this.#sampleRate},channels=${this.#outParams.audioChannels},layout=interleaved`,
    );
    audiocapsfilter.setProperty("caps", audiocaps);
    const appsinkAudio = gst.makeAppSink();
    appsinkAudio.setProperty("emit-signals", true);
    appsinkAudio.setProperty("sync", this.#outParams.clockSync);
    appsinkAudio.connect("new-sample", (appsink: GstAppSink) =>
      this.#appsinkAudioNewSample(appsink),
    );

    this.#player.add(queueAudio);
    this.#player.add(audioconvert);
    this.#player.add(audioresample);
    this.#player.add(audiocapsfilter);
    this.#player.add(appsinkAudio);
    queueAudio.syncStateWithParent();
    audioconvert.syncStateWithParent();
    audioresample.syncStateWithParent();
    audiocapsfilter.syncStateWithParent();
    appsinkAudio.syncStateWithParent();

    queueAudio.link(audioconvert);
    audioconvert.link(audioresample);
    audioresample.link(audiocapsfilter);
    audiocapsfilter.link(appsinkAudio);

    const queuePad = queueAudio.getStaticPad("sink");
    pad.link(queuePad);
  }

  /** Set up video processing pipeline from decoded video pad. */
  #decodebinVideo(pad: GstPad): void {
    if (this.#player === null) throw new Error("GStreamer pipeline already released");
    const gst = this.#gst;
    const queueVideo = gst.makeElement("queue");
    const videoconvert = gst.makeElement("videoconvert");
    const videoscale = gst.makeElement("videoscale");
    const videocapsfilter = gst.makeElement("capsfilter");
    const videocaps = gst.capsFromString(
      `video/x-raw,format=RGB,width=${this.#outParams.videoWidth},height=${this.#outParams.videoHeight}`,
    );
    videocapsfilter.setProperty("caps", videocaps);

    const appsinkVideo = gst.makeAppSink();
    appsinkVideo.setProperty("emit-signals", true);
    appsinkVideo.setProperty("sync", this.#outParams.clockSync);
    appsinkVideo.connect("new-sample", (appsink: GstAppSink) =>
      this.#appsinkVideoNewSample(appsink),
    );

    this.#player.add(queueVideo);
    this.#player.add(videoconvert);
    this.#player.add(videoscale);
    this.#player.add(videocapsfilter);
    this.#player.add(appsinkVideo);
    queueVideo.syncStateWithParent();
    videoconvert.syncStateWithParent();
    videoscale.syncStateWithParent();
    videocapsfilter.syncStateWithParent();
    appsinkVideo.syncStateWithParent();

    queueVideo.link(videoconvert);
    videoconvert.link(videoscale);
    videoscale.link(videocapsfilter);
    videocapsfilter.link(appsinkVideo);

    const queuePad = queueVideo.getStaticPad("sink");
    pad.link(queuePad);
  }

  /** Handle new audio samples from GStreamer appsink. */
  #appsinkAudioNewSample(appsink: GstAppSink): "OK" {
    const data = appsink.pullSample().read();
    const frame = new OutputAudioRawFrame({
      audio: data,
      sampleRate: this.#sampleRate,
      numChannels: this.#outParams.audioChannels,
    });
    // Upstream uses run_coroutine_threadsafe; there are no threads here, so the
    // push runs as a tracked task on the processor's loop.
    this.createTask(() => this.pushFrame(frame), "appsink_audio_push");
    return "OK";
  }

  /** Handle new video samples from GStreamer appsink. */
  #appsinkVideoNewSample(appsink: GstAppSink): "OK" {
    const data = appsink.pullSample().read();
    const frame = new OutputImageRawFrame({
      image: data,
      size: [this.#outParams.videoWidth, this.#outParams.videoHeight],
      format: "RGB",
    });
    this.createTask(() => this.pushFrame(frame), "appsink_video_push");
    return "OK";
  }
}
