// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rtvi_processor.py

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Event, waitFor } from "@pipedog/asyncio";
import { KeypadEntry } from "../src/audio/dtmf/types.ts";
import { SystemClock } from "../src/clocks/system_clock.ts";
import {
  type Frame,
  InputAudioRawFrame,
  InputDTMFFrame,
  InputTransportMessageFrame,
  type InputTransportMessageFrameOptions,
  InputTransportStartAudioStreamingFrame,
  InterruptionFrame,
  LLMConfigureOutputFrame,
  LLMMessagesAppendFrame,
  OutputTransportMessageUrgentFrame,
  StartFrame,
  UserFileRawFrame,
  UserImageRawFrame,
} from "../src/frames/frames.ts";
import {
  FrameDirection,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import {
  RTVIClientMessageFrame,
  RTVISendTextFrame,
} from "../src/processors/frameworks/rtvi/frames.ts";
import * as RTVI from "../src/processors/frameworks/rtvi/models.ts";
import { RTVIProcessor } from "../src/processors/frameworks/rtvi/processor.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";

/**
 * Build a setup configuration for a processor used outside a pipeline.
 *
 * Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`.
 */
function frameProcessorSetup(
  taskManager: BaseTaskManager | null = null,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager: taskManager as BaseTaskManager,
  });
}

function latin1Bytes(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function b64encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

// The id of the client message that marks the end of the messages before it.
const _SYNC_ID = "sync";

/** A started RTVIProcessor, the client messages it gets and what it pushes. */
class _Client {
  processor: RTVIProcessor;
  // The transport messages the processor sends, and every other frame it pushes.
  sent: Record<string, any>[] = [];
  pushed: Frame[] = [];
  #synced = new Event();

  constructor() {
    this.processor = new RTVIProcessor();
    this.processor.pushFrame = (frame, direction) => this.#record(frame, direction);
  }

  async start(): Promise<void> {
    await this.processor.setup(frameProcessorSetup(new TaskManager()));
    await this.processor.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    this.pushed.length = 0;
  }

  async cleanup(): Promise<void> {
    await this.processor.cleanup();
  }

  /** Handle a client message, and wait until the processor is done with it. */
  async receive(type: string, data: unknown = null, id = "msg-1"): Promise<void> {
    const message: Record<string, unknown> = { label: RTVI.MESSAGE_LABEL, type, id };
    if (data !== null && data !== undefined) {
      message.data = data;
    }
    await this.receiveFrame(new InputTransportMessageFrame({ message }));
  }

  /** Handle a transport message, and wait until the processor is done with it. */
  async receiveFrame(frame: InputTransportMessageFrame): Promise<void> {
    await this.processor.processFrame(frame, FrameDirection.DOWNSTREAM);
    // Messages are handled in order, so once this one is, so is the one before.
    this.#synced.clear();
    await this.processor.handleMessage(
      new RTVI.Message({ type: "client-message", id: _SYNC_ID, data: { t: "sync" } }),
    );
    await waitFor(this.#synced.wait(), 5);
  }

  /** The errors the processor answered with. */
  errors(): string[] {
    return this.sent.filter((m) => m.type === "error-response").map((m) => m.data.error);
  }

  async #record(
    frame: Frame,
    _direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    if (frame instanceof RTVIClientMessageFrame && frame.msgId === _SYNC_ID) {
      this.#synced.set();
    } else if (frame instanceof OutputTransportMessageUrgentFrame) {
      this.sent.push(frame.message as Record<string, any>);
    } else {
      this.pushed.push(frame);
    }
  }
}

/** Shared setup of the upstream `_ClientTestCase`. */
function clientTestCase(): { readonly client: _Client; newClient(): Promise<_Client> } {
  const clients: _Client[] = [];
  let client: _Client;

  async function newClient(): Promise<_Client> {
    const c = new _Client();
    await c.start();
    clients.push(c);
    return c;
  }

  beforeEach(async () => {
    client = await newClient();
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      await c.cleanup();
    }
  });

  return {
    get client() {
      return client;
    },
    newClient,
  };
}

describe("TestRTVIClientReadyVersionHandling", () => {
  const ctx = clientTestCase();

  /** Send client-ready with `version`, or with no data when it's null. */
  async function clientReady(version: string | null, client?: _Client): Promise<void> {
    const c = client ?? ctx.client;
    let data: unknown = null;
    if (version !== null) {
      data = { version, about: { library: "test-client" } };
    }
    await c.receive("client-ready", data, "req-1");
  }

  // -- Fully compatible versions (protocol major 2) -------------------------

  test("test_valid_version_2_0_0_sends_no_error", async () => {
    await clientReady("2.0.0");
    expect(ctx.client.errors()).toEqual([]);
    expect(ctx.client.processor.clientVersion).toEqual([2, 0, 0]);
  });

  test("test_valid_version_2_3_1_sends_no_error", async () => {
    await clientReady("2.3.1");
    expect(ctx.client.errors()).toEqual([]);
    expect(ctx.client.processor.clientVersion).toEqual([2, 3, 1]);
  });

  // -- Deprecated legacy version (1.4.x) ------------------------------------

  // TODO: enable this once RTVI 2.0.0 is supported by all our client SDKs, and
  // we start to emit the warnings again. (Commented out upstream:
  // test_legacy_version_1_4_0_sends_deprecation_warning.)

  test("test_legacy_version_sets_client_ready", async () => {
    // 1.4.x clients still become client-ready despite the warning.
    await clientReady("1.4.0");
    expect(ctx.client.processor.clientReady).toBe(true);
  });

  test("test_legacy_version_1_0_0_sets_client_ready", async () => {
    // Any 1.x client is accepted as legacy.
    await clientReady("1.0.0");
    expect(ctx.client.errors()).toEqual([]);
    expect(ctx.client.processor.clientReady).toBe(true);
  });

  test("test_legacy_version_1_2_0_sets_client_ready", async () => {
    // Any 1.x client is accepted as legacy.
    await clientReady("1.2.0");
    expect(ctx.client.errors()).toEqual([]);
    expect(ctx.client.processor.clientReady).toBe(true);
  });

  // -- Incompatible versions ------------------------------------------------

  test("test_version_below_1_0_0_sends_error", async () => {
    await clientReady("0.3.0");
    const errors = ctx.client.errors();
    expect(errors.length).toEqual(1);
    const errorMsg = errors[0] as string;
    expect(errorMsg).toContain("0.3.0");
    expect(errorMsg).toContain("not compatible");
  });

  test("test_no_version_sends_error", async () => {
    // Client sends no data.
    await clientReady(null);
    const errors = ctx.client.errors();
    expect(errors.length).toEqual(1);
    expect(errors[0]).toContain("unknown");
  });

  test("test_invalid_version_format_sends_error", async () => {
    const badVersions = ["not-a-version", "123", "1.2.3.0", "junk", "1.2"];
    for (const version of badVersions) {
      // subTest(version=version)
      const client = await ctx.newClient();
      await clientReady(version, client);
      const errors = client.errors();
      expect(errors.length).toEqual(1);
      const errorMsg = errors[0] as string;
      expect(errorMsg).toContain("Invalid client version format");
      expect(errorMsg).toContain(version);
    }
  });

  test("test_error_message_includes_compatibility_warning", async () => {
    // Incompatible version errors should append the compatibility warning.
    for (const version of ["0.9.9", "3.0.0"]) {
      // subTest(version=version)
      const client = await ctx.newClient();
      await clientReady(version, client);
      const errors = client.errors();
      expect(errors.length).toEqual(1);
      expect(errors[0]).toContain("Compatibility issues may occur");
    }
  });

  test("test_client_ready_is_set_even_on_version_error", async () => {
    // Client-ready state should be set regardless of version errors.
    await clientReady("0.3.0");
    expect(ctx.client.processor.clientReady).toBe(true);
  });

  test("test_client_ready_is_set_when_no_data", async () => {
    await clientReady(null);
    expect(ctx.client.processor.clientReady).toBe(true);
  });

  test("test_client_ready_pushes_start_audio_streaming_frame", async () => {
    await clientReady(null);
    expect(ctx.client.pushed.some((f) => f instanceof InputTransportStartAudioStreamingFrame)).toBe(
      true,
    );
  });
});

describe("TestRTVIFrameBasedAudio", () => {
  const ctx = clientTestCase();

  // The `transport` constructor parameter is deprecated upstream and not ported.
  test.skip("test_transport_param_is_deprecated", () => {});

  test("test_raw_audio_pushes_input_audio_frame_downstream", async () => {
    await ctx.client.receive("raw-audio", {
      base64Audio: "AAAA",
      sampleRate: 16000,
      numChannels: 1,
    });
    const pushed = ctx.client.pushed;
    expect(ctx.client.errors()).toEqual([]);
    expect(pushed.length).toEqual(1);
    expect(pushed[0]).toBeInstanceOf(InputAudioRawFrame);
    expect((pushed[0] as InputAudioRawFrame).sampleRate).toEqual(16000);
  });

  test("test_raw_audio_batch_pushes_one_frame_per_chunk_in_order", async () => {
    const chunks = [b64encode(new Uint8Array([1, 0])), b64encode(new Uint8Array([2, 0]))];
    await ctx.client.receive("raw-audio-batch", {
      base64AudioBatch: chunks,
      sampleRate: 16000,
      numChannels: 1,
    });
    expect(ctx.client.errors()).toEqual([]);
    expect(ctx.client.pushed.map((f) => (f as InputAudioRawFrame).audio)).toEqual([
      new Uint8Array([1, 0]),
      new Uint8Array([2, 0]),
    ]);
  });

  test("test_raw_audio_without_sample_rate_gets_error_response", async () => {
    await ctx.client.receive("raw-audio", { base64Audio: "AAAA", numChannels: 1 });
    expect(ctx.client.errors().length).toEqual(1);
    expect(ctx.client.pushed).toEqual([]);
  });

  test("test_raw_audio_batch_with_bad_chunk_pushes_nothing", async () => {
    await ctx.client.receive("raw-audio-batch", {
      base64AudioBatch: ["AAAA", "not base64!"],
      sampleRate: 16000,
      numChannels: 1,
    });
    expect(ctx.client.errors().length).toEqual(1);
    expect(ctx.client.pushed).toEqual([]);
  });
});

describe("TestRTVIDTMF", () => {
  const ctx = clientTestCase();

  test("test_dtmf_pushes_input_dtmf_frame_downstream", async () => {
    await ctx.client.receive("dtmf", { buttons: ["1"] });
    const pushed = ctx.client.pushed;
    expect(pushed.length).toEqual(1);
    expect(pushed[0]).toBeInstanceOf(InputDTMFFrame);
    expect((pushed[0] as InputDTMFFrame).button).toEqual(KeypadEntry.ONE);
  });

  test("test_dtmf_sequence_pushes_one_frame_per_key_in_order", async () => {
    await ctx.client.receive("dtmf", { buttons: ["1", "2", "#"] });
    const pushed = ctx.client.pushed;
    expect(pushed.length).toEqual(3);
    for (const frame of pushed) {
      expect(frame).toBeInstanceOf(InputDTMFFrame);
    }
    expect(pushed.map((f) => (f as InputDTMFFrame).button)).toEqual([
      KeypadEntry.ONE,
      KeypadEntry.TWO,
      KeypadEntry.POUND,
    ]);
  });

  test("test_dtmf_input_data_rejects_invalid_button", () => {
    expect(() => RTVI.DTMFInputData.modelValidate({ buttons: ["1", "Z"] })).toThrow(
      RTVI.ValidationError,
    );
  });

  test("test_dtmf_input_data_rejects_empty_list", () => {
    expect(() => RTVI.DTMFInputData.modelValidate({ buttons: [] })).toThrow(RTVI.ValidationError);
  });

  test("test_dtmf_input_data_rejects_legacy_button_field", () => {
    expect(() => RTVI.DTMFInputData.modelValidate({ button: "1" })).toThrow(RTVI.ValidationError);
  });
});

describe("TestRTVISendFile", () => {
  const ctx = clientTestCase();

  async function sendFile(
    source: RTVI.FileBytes | RTVI.FileUrl,
    {
      fmt = "application/pdf",
      name = null,
      content = "",
      options = null,
    }: {
      fmt?: string;
      name?: string | null;
      content?: string;
      options?: RTVI.SendFileOptions | null;
    } = {},
  ): Promise<void> {
    const data = new RTVI.SendFileData({
      content,
      file: new RTVI.File({ format: fmt, name, source }),
      options: options ?? new RTVI.SendFileOptions({ runImmediately: false, audioResponse: true }),
    });
    await ctx.client.receive("send-file", data.modelDump());
  }

  /** What the processor pushed, without the interruptions it broadcast. */
  function pushedFrames(): Frame[] {
    return ctx.client.pushed.filter((f) => !(f instanceof InterruptionFrame));
  }

  function interrupted(): boolean {
    return ctx.client.pushed.some((f) => f instanceof InterruptionFrame);
  }

  // -- FileBytes ------------------------------------------------------------

  test("test_file_bytes_pdf_pushes_user_file_frame", async () => {
    const raw = latin1Bytes("%PDF-1.4 fake content");
    const b64 = b64encode(raw);
    await sendFile(new RTVI.FileBytes({ bytes: b64 }), { fmt: "application/pdf" });

    const frames = pushedFrames();
    expect(frames.length).toEqual(1);
    expect(frames[0]).toBeInstanceOf(UserFileRawFrame);
    const frame = frames[0] as UserFileRawFrame;
    expect(frame.file).toEqual(`data:application/pdf;base64,${b64}`);
    expect(frame.format).toEqual("application/pdf");
  });

  test("test_file_bytes_pdf_stores_filename", async () => {
    const raw = latin1Bytes("%PDF-1.4 fake content");
    const b64 = b64encode(raw);
    await sendFile(new RTVI.FileBytes({ bytes: b64 }), {
      fmt: "application/pdf",
      name: "report.pdf",
    });

    const frames = pushedFrames();
    expect((frames[0] as UserFileRawFrame).filename).toEqual("report.pdf");
  });

  test("test_file_bytes_image_pushes_user_image_frame_with_bytes", async () => {
    const raw = latin1Bytes("\x89PNG\r\n\x1a\n fake png");
    const b64 = b64encode(raw);
    await sendFile(new RTVI.FileBytes({ bytes: b64 }), { fmt: "image/png" });

    const frames = pushedFrames();
    expect(frames.length).toEqual(1);
    expect(frames[0]).toBeInstanceOf(UserImageRawFrame);
    const frame = frames[0] as UserImageRawFrame;
    expect(frame.image).toBeInstanceOf(Uint8Array);
    expect(frame.image).toEqual(raw);
  });

  // -- FileBytes carrying a full data URL -----------------------------------

  test("test_file_bytes_data_url_not_double_wrapped", async () => {
    const raw = latin1Bytes("%PDF-1.4 fake content");
    const b64 = b64encode(raw);
    const dataUrl = `data:application/pdf;base64,${b64}`;
    await sendFile(new RTVI.FileBytes({ bytes: dataUrl }), { fmt: "application/pdf" });

    const frames = pushedFrames();
    expect(frames.length).toEqual(1);
    expect(frames[0]).toBeInstanceOf(UserFileRawFrame);
    expect((frames[0] as UserFileRawFrame).file).toEqual(dataUrl);
  });

  test("test_file_bytes_image_data_url_decodes_to_raw_bytes", async () => {
    const raw = latin1Bytes("\x89PNG\r\n\x1a\n fake png");
    const b64 = b64encode(raw);
    const dataUrl = `data:image/png;base64,${b64}`;
    await sendFile(new RTVI.FileBytes({ bytes: dataUrl }), { fmt: "image/png" });

    const frames = pushedFrames();
    expect(frames.length).toEqual(1);
    expect(frames[0]).toBeInstanceOf(UserImageRawFrame);
    expect((frames[0] as UserImageRawFrame).image).toEqual(raw);
  });

  // -- FileUrl (always passed through unresolved) ----------------------------

  test("test_file_url_pushes_user_file_frame_with_url_source", async () => {
    await sendFile(new RTVI.FileUrl({ url: "https://example.com/doc.pdf" }), {
      fmt: "application/pdf",
    });

    const frames = pushedFrames();
    expect(frames.length).toEqual(1);
    expect(frames[0]).toBeInstanceOf(UserFileRawFrame);
    const frame = frames[0] as UserFileRawFrame;
    expect(frame.type).toEqual("url");
    expect(frame.file).toEqual("https://example.com/doc.pdf");
  });

  test("test_file_url_image_pushes_user_file_frame_not_image_frame", async () => {
    // A URL-sourced image stays a file frame; resolution happens at the LLM service.
    await sendFile(new RTVI.FileUrl({ url: "https://example.com/photo.png" }), {
      fmt: "image/png",
    });

    const frames = pushedFrames();
    expect(frames.length).toEqual(1);
    expect(frames[0]).toBeInstanceOf(UserFileRawFrame);
    expect((frames[0] as UserFileRawFrame).type).toEqual("url");
  });

  test("test_file_url_cloud_and_storage_schemes_pass_through", async () => {
    for (const url of [
      "s3://my-bucket/doc.pdf",
      "gs://my-bucket/doc.pdf",
      "pipecat:0123456789abcdef0123456789abcdef",
    ]) {
      // subTest(url=url)
      ctx.client.pushed.length = 0;
      await sendFile(new RTVI.FileUrl({ url }), { fmt: "application/pdf" });

      const frames = pushedFrames();
      expect(frames.length).toEqual(1);
      expect(frames[0]).toBeInstanceOf(UserFileRawFrame);
      const frame = frames[0] as UserFileRawFrame;
      expect(frame.type).toEqual("url");
      expect(frame.file).toEqual(url);
    }
  });

  // -- Options ---------------------------------------------------------------

  test("test_run_immediately_true_interrupts_bot", async () => {
    await sendFile(new RTVI.FileUrl({ url: "https://example.com/doc.pdf" }), {
      fmt: "application/pdf",
      options: new RTVI.SendFileOptions({ runImmediately: true }),
    });

    expect(interrupted()).toBe(true);
    const frames = pushedFrames();
    expect(frames.length).toEqual(1);
    expect((frames[0] as UserFileRawFrame).runLlm).toBe(true);
  });

  test("test_run_immediately_false_does_not_interrupt_bot", async () => {
    await sendFile(new RTVI.FileUrl({ url: "https://example.com/doc.pdf" }), {
      fmt: "application/pdf",
    });

    expect(interrupted()).toBe(false);
    const frames = pushedFrames();
    expect((frames[0] as UserFileRawFrame).runLlm).toBe(false);
  });
});

interface ParticipantMessageFrameOptions extends InputTransportMessageFrameOptions {
  participantId?: string | null;
}

/** A transport message that names its sender, as Daily's and LiveKit's do. */
class ParticipantMessageFrame extends InputTransportMessageFrame {
  participantId: string | null;

  constructor(options: ParticipantMessageFrameOptions) {
    super(options);
    this.participantId = options.participantId ?? null;
  }
}

describe("TestRTVISendText", () => {
  const ctx = clientTestCase();

  function sendTextMessage(options: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      label: RTVI.MESSAGE_LABEL,
      type: "send-text",
      id: "msg-1",
      data: { content: "Hello.", options: { run_immediately: false, ...options } },
    };
  }

  test("test_the_text_is_acknowledged_once_it_is_appended", async () => {
    await ctx.client.receiveFrame(new InputTransportMessageFrame({ message: sendTextMessage() }));

    const frames = ctx.client.pushed;
    expect(frames.map((f) => f.constructor)).toEqual([LLMMessagesAppendFrame, RTVISendTextFrame]);
    const ack = frames[1] as RTVISendTextFrame;
    expect([ack.msgId, ack.text]).toEqual(["msg-1", "Hello."]);
  });

  test("test_the_text_is_acknowledged_with_the_sender_the_transport_names", async () => {
    await ctx.client.receiveFrame(
      new ParticipantMessageFrame({ message: sendTextMessage(), participantId: "user" }),
    );

    const frame = ctx.client.pushed.at(-1);
    expect(frame).toBeInstanceOf(RTVISendTextFrame);
    const ack = frame as RTVISendTextFrame;
    expect([ack.msgId, ack.userId]).toEqual(["msg-1", "user"]);
  });

  test("test_the_text_is_acknowledged_without_a_sender_the_transport_doesnt_name", async () => {
    await ctx.client.receiveFrame(new InputTransportMessageFrame({ message: sendTextMessage() }));

    const frame = ctx.client.pushed.at(-1);
    expect(frame).toBeInstanceOf(RTVISendTextFrame);
    const ack = frame as RTVISendTextFrame;
    expect([ack.msgId, ack.userId]).toEqual(["msg-1", null]);
  });

  test("test_the_text_is_acknowledged_before_the_tts_setting_is_restored", async () => {
    await ctx.client.receiveFrame(
      new InputTransportMessageFrame({ message: sendTextMessage({ audio_response: false }) }),
    );

    expect(ctx.client.pushed.map((f) => f.constructor)).toEqual([
      LLMConfigureOutputFrame,
      LLMMessagesAppendFrame,
      RTVISendTextFrame,
      LLMConfigureOutputFrame,
    ]);
  });
});

describe("TestRTVITransportMessage", () => {
  const ctx = clientTestCase();

  test("test_a_message_that_isnt_a_dict_is_ignored", async () => {
    // A client can send any JSON value, but only a dict can be an RTVI message.
    for (const message of [["hello"], "hello", 1, null]) {
      // subTest(message=message)
      await ctx.client.receiveFrame(new InputTransportMessageFrame({ message }));
      expect(ctx.client.sent).toEqual([]);
      expect(ctx.client.pushed).toEqual([]);
    }
  });
});
