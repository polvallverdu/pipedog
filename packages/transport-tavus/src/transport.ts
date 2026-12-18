// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/tavus/transport.py

/**
 * Tavus transport implementation for Pipecat.
 *
 * This module provides integration with the Tavus platform for creating conversational
 * AI applications with avatars. It manages conversation sessions and provides real-time
 * audio/video streaming capabilities through the Tavus API.
 *
 * DIVERGENCES from upstream:
 *
 * - `aiohttp.ClientSession` becomes an optional `fetch` function (default: the global
 *   `fetch`), so the API client runs on every runtime and tests can inject a fake.
 * - Upstream's pydantic `TavusCallbacks` and `TavusParams` are classes with options
 *   constructors. The deprecated `TavusParams.audio_out_faster_than_realtime` (and the
 *   validator that carried it over to `audio_out_skip_pacing`) is not ported.
 * - Daily's `AudioData` is described by `TavusAudioData` (`audioFrames`, `sampleRate`,
 *   `numChannels`), the fields the transport reads.
 * - The Daily client types come from `@pipedog/transport-daily/transport`.
 */

import {
  currentSignal,
  monotonic,
  Queue,
  rethrowIfCancelled,
  sleep,
  type Task,
  TimeoutError,
  waitFor,
} from "@pipedog/asyncio";
import type { BaseAudioResampler } from "@pipedog/core/audio/resamplers/base_audio_resampler";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import {
  EMPHASIS_DELIVERY,
  ExpressionDelivery,
  FAST_DELIVERY,
  SLOW_DELIVERY,
} from "@pipedog/core/expressive/expression";
import type { ExpressionPolicy } from "@pipedog/core/expressive/policy";
import {
  BotConnectedFrame,
  BotStoppedSpeakingFrame,
  type CancelFrame,
  ClientConnectedFrame,
  type EndFrame,
  type Frame,
  InputAudioRawFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
  type StartFrame,
  TTSStoppedFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import { BotCapabilities } from "@pipedog/core/pipeline/capabilities";
import {
  FrameDirection,
  type FrameProcessor,
  type FrameProcessorOptions,
  type FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { BaseInputTransport } from "@pipedog/core/transports/base_input";
import {
  BaseOutputTransport,
  BOT_VAD_STOP_FALLBACK_SECS,
} from "@pipedog/core/transports/base_output";
import { BaseTransport, type TransportParams } from "@pipedog/core/transports/base_transport";
import type { BaseTaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { getEnv } from "@pipedog/core/utils/env";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";
import { acquires, releases } from "@pipedog/core/utils/shared";
import {
  DailyCallbacks,
  DailyParams,
  type DailyParamsOptions,
  DailyTransportClient,
} from "@pipedog/transport-daily/transport";

type AnyDict = Record<string, any>;

/** The fetch signature `TavusApi` calls (the global `fetch` by default). */
export type TavusFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** What Tavus returns when a conversation is created. */
export interface TavusConversation {
  conversation_id: string;
  conversation_url: string;
  [key: string]: unknown;
}

/** Throw for a non-2xx response, as aiohttp's `raise_for_status()`. */
function raiseForStatus(r: Response, url: string): void {
  if (!r.ok) {
    throw new Error(`${r.status}, message='${r.statusText}', url='${url}'`);
  }
}

/**
 * Helper class for interacting with the Tavus API (v2).
 *
 * Provides methods for creating and managing conversations with Tavus avatars,
 * including conversation lifecycle management and persona information retrieval.
 */
export class TavusApi {
  static readonly BASE_URL = "https://tavusapi.com/v2";
  static readonly MOCK_CONVERSATION_ID = "dev-conversation";
  static readonly MOCK_PERSONA_NAME = "TestTavusTransport";

  #apiKey: string;
  #fetch: TavusFetch | null;
  #headers: Record<string, string>;
  #devRoomUrl: string | undefined;

  /**
   * Initialize the TavusApi client.
   *
   * @param apiKey Tavus API key for authentication.
   * @param fetchFn A fetch function for making HTTP requests (default: the global `fetch`).
   */
  constructor(apiKey: string, fetchFn: TavusFetch | null = null) {
    this.#apiKey = apiKey;
    this.#fetch = fetchFn;
    this.#headers = { "Content-Type": "application/json", "x-api-key": this.#apiKey };
    // Only for development
    this.#devRoomUrl = getEnv("TAVUS_SAMPLE_ROOM_URL");
  }

  #request(url: string, init: RequestInit): Promise<Response> {
    const fetchFn = this.#fetch ?? ((u, i) => fetch(u, i));
    return fetchFn(url, { ...init, headers: this.#headers, signal: currentSignal() });
  }

  /**
   * Create a new conversation with the specified replica and persona.
   *
   * @param replicaId ID of the replica to use in the conversation.
   * @param personaId ID of the persona to use in the conversation.
   * @returns Object containing conversation_id and conversation_url.
   */
  async createConversation(replicaId: string, personaId: string): Promise<TavusConversation> {
    if (this.#devRoomUrl) {
      return {
        conversation_id: TavusApi.MOCK_CONVERSATION_ID,
        conversation_url: this.#devRoomUrl,
      };
    }

    logger.debug(`Creating Tavus conversation: replica=${replicaId}, persona=${personaId}`);
    const url = `${TavusApi.BASE_URL}/conversations`;
    const payload = {
      replica_id: replicaId,
      persona_id: personaId,
    };
    const r = await this.#request(url, { method: "POST", body: pyJsonDumps(payload) });
    raiseForStatus(r, url);
    const response = (await r.json()) as TavusConversation;
    logger.debug(`Created Tavus conversation: ${pyJsonDumps(response)}`);
    return response;
  }

  /**
   * End an existing conversation.
   *
   * @param conversationId ID of the conversation to end.
   */
  async endConversation(conversationId: string | null): Promise<void> {
    if (conversationId === null || conversationId === TavusApi.MOCK_CONVERSATION_ID) {
      return;
    }

    const url = `${TavusApi.BASE_URL}/conversations/${conversationId}/end`;
    const r = await this.#request(url, { method: "POST" });
    raiseForStatus(r, url);
    logger.debug(`Ended Tavus conversation ${conversationId}`);
  }

  /**
   * Get the name of a persona by ID.
   *
   * @param personaId ID of the persona to retrieve.
   * @returns The name of the persona.
   */
  async getPersonaName(personaId: string): Promise<string> {
    if (this.#devRoomUrl !== undefined) {
      return TavusApi.MOCK_PERSONA_NAME;
    }

    const url = `${TavusApi.BASE_URL}/personas/${personaId}`;
    const r = await this.#request(url, { method: "GET" });
    raiseForStatus(r, url);
    const response = (await r.json()) as AnyDict;
    logger.debug(`Fetched Tavus persona: ${pyJsonDumps(response)}`);
    return response.persona_name as string;
  }
}

/** A facial emotion the Tavus replica can express. */
export const TavusEmotion = {
  NEUTRAL: "neutral",
  HAPPINESS: "happiness",
  SADNESS: "sadness",
  ANGER: "anger",
  FEAR: "fear",
  SURPRISE: "surprise",
  DISGUST: "disgust",
  CONTEMPT: "contempt",
} as const;
export type TavusEmotion = (typeof TavusEmotion)[keyof typeof TavusEmotion];

/**
 * The Tavus emotion each universal delivery converts to: Pipecat's core deliveries
 * (`CORE_DELIVERY`), and the plainest deliveries of each emotion the core leaves
 * out. Any other delivery, and the voice's baseline, converts to neutral.
 */
export const TAVUS_DELIVERY_EMOTIONS: Record<string, TavusEmotion> = {
  [ExpressionDelivery.CALM]: TavusEmotion.NEUTRAL,
  [ExpressionDelivery.CURIOUS]: TavusEmotion.NEUTRAL,
  [ExpressionDelivery.CONFIDENT]: TavusEmotion.NEUTRAL,
  [ExpressionDelivery.WARM]: TavusEmotion.HAPPINESS,
  [ExpressionDelivery.EXCITED]: TavusEmotion.HAPPINESS,
  [ExpressionDelivery.GRATEFUL]: TavusEmotion.HAPPINESS,
  [ExpressionDelivery.HAPPY]: TavusEmotion.HAPPINESS,
  [ExpressionDelivery.SYMPATHETIC]: TavusEmotion.SADNESS,
  [ExpressionDelivery.APOLOGETIC]: TavusEmotion.SADNESS,
  [ExpressionDelivery.SAD]: TavusEmotion.SADNESS,
  [ExpressionDelivery.SURPRISED]: TavusEmotion.SURPRISE,
  [ExpressionDelivery.ANGRY]: TavusEmotion.ANGER,
  [ExpressionDelivery.FEARFUL]: TavusEmotion.FEAR,
  [ExpressionDelivery.SCARED]: TavusEmotion.FEAR,
  [ExpressionDelivery.DISGUSTED]: TavusEmotion.DISGUST,
  [ExpressionDelivery.CONTEMPTUOUS]: TavusEmotion.CONTEMPT,
};

/**
 * Tell which of an expression policy's deliveries the replica has no emotion for.
 *
 * The replica shows neutral when the bot speaks in one of them.
 *
 * @param policy The pipeline's expression policy, or null for the default.
 * @returns The warning, or null when the replica has an emotion for every delivery
 *   the policy offers, as it has for the core ones offered without a list.
 *   Slow and fast set the pace, not an emotion, so they're never named.
 */
export function tavusPolicyWarning(policy: ExpressionPolicy | null): string | null {
  if (policy === null || policy.delivery === null) {
    return null;
  }
  const handled = new Set<string>([
    ...Object.keys(TAVUS_DELIVERY_EMOTIONS),
    SLOW_DELIVERY,
    FAST_DELIVERY,
  ]);
  const unmapped = policy.delivery.filter((name) => !handled.has(name));
  if (unmapped.length === 0) {
    return null;
  }
  return (
    `the Tavus replica has no emotion for ${unmapped.join(", ")} from the expression ` +
    "policy, so it shows neutral when the bot speaks in them"
  );
}

export interface TavusCallbacksOptions {
  /** Called when the bot joins the Daily room. */
  onJoined: (data: AnyDict) => Promise<void>;
  /** Called when a participant joins the conversation. */
  onParticipantJoined: (participant: AnyDict) => Promise<void>;
  /** Called when a participant leaves the conversation. */
  onParticipantLeft: (participant: AnyDict, reason: string) => Promise<void>;
}

/** Callback handlers for Tavus events. */
export class TavusCallbacks {
  onJoined: (data: AnyDict) => Promise<void>;
  onParticipantJoined: (participant: AnyDict) => Promise<void>;
  onParticipantLeft: (participant: AnyDict, reason: string) => Promise<void>;

  constructor(options: TavusCallbacksOptions) {
    this.onJoined = options.onJoined;
    this.onParticipantJoined = options.onParticipantJoined;
    this.onParticipantLeft = options.onParticipantLeft;
  }
}

export interface TavusParamsOptions extends DailyParamsOptions {
  /**
   * Whether to send bot audio app messages as fast as possible instead of paced to
   * real playback time. Enabled by default: it hands Tavus a larger rendering buffer,
   * since TTS audio is typically generated well faster than realtime and pacing it
   * throttles delivery to 1x. Set to false when a downstream processor (e.g.
   * `AudioBufferProcessor`) needs bot audio to arrive at the pipeline at roughly
   * real time.
   */
  audioOutSkipPacing?: boolean;
}

/**
 * Configuration parameters for the Tavus transport.
 *
 * Defaults: `audioInEnabled` true, `audioOutEnabled` true, `microphoneOutEnabled`
 * false, `audioOutSkipPacing` true (see `TavusParamsOptions.audioOutSkipPacing`).
 */
export class TavusParams extends DailyParams {
  constructor(options: TavusParamsOptions = {}) {
    super({
      ...options,
      audioInEnabled: options.audioInEnabled ?? true,
      audioOutEnabled: options.audioOutEnabled ?? true,
      microphoneOutEnabled: options.microphoneOutEnabled ?? false,
      audioOutSkipPacing: options.audioOutSkipPacing ?? true,
    });
  }
}

/** Audio received from a participant: the fields of Daily's `AudioData` the transport reads. */
export interface TavusAudioData {
  audioFrames: Uint8Array;
  sampleRate: number;
  numChannels: number;
}

/** A growable byte buffer (Python's `bytearray`). */
class ByteBuffer {
  #data = new Uint8Array(0);

  get length(): number {
    return this.#data.length;
  }

  extend(bytes: Uint8Array): void {
    const merged = new Uint8Array(this.#data.length + bytes.length);
    merged.set(this.#data);
    merged.set(bytes, this.#data.length);
    this.#data = merged;
  }

  /** Remove and return the first `n` bytes. */
  take(n: number): Uint8Array {
    const head = this.#data.slice(0, n);
    this.#data = this.#data.slice(n);
    return head;
  }

  toBytes(): Uint8Array {
    return this.#data.slice();
  }

  clear(): void {
    this.#data = new Uint8Array(0);
  }
}

export interface TavusTransportClientOptions {
  /** The name of the Pipecat bot instance. */
  botName: string;
  /** Optional parameters for Tavus operation. */
  params?: TavusParams | null;
  /** Callback handlers for Tavus-related events. */
  callbacks: TavusCallbacks;
  /** API key for authenticating with Tavus API. */
  apiKey: string;
  /** ID of the replica to use in the Tavus conversation. */
  replicaId: string;
  /**
   * ID of the Tavus persona. Defaults to "pipecat0", which signals Tavus to use the
   * TTS voice of the Pipecat bot instead of a Tavus persona voice, and to expect
   * audio over the `conversation.echo` app message API.
   */
  personaId?: string;
  /** The fetch function for making async HTTP requests (default: the global `fetch`). */
  fetch?: TavusFetch | null;
}

/**
 * Transport client that integrates Pipecat with the Tavus platform.
 *
 * A transport client that integrates a Pipecat Bot with the Tavus platform by managing
 * conversation sessions using the Tavus API.
 *
 * This client uses `TavusApi` to interact with the Tavus backend services. When a conversation
 * is started via `TavusApi`, Tavus provides a `roomURL` that can be used to connect the Pipecat Bot
 * into the same virtual room where the TavusBot is operating.
 */
export class TavusTransportClient {
  #botName: string;
  #api: TavusApi;
  #replicaId: string;
  #personaId: string;
  #conversationId: string | null = null;
  #client: DailyTransportClient | null = null;
  #callbacks: TavusCallbacks;
  #params: TavusParams;
  #taskManager: BaseTaskManager | null = null;
  #resampler: BaseAudioResampler = createStreamResampler({ clearAfterSecs: null });
  #audioQueue: Queue<OutputAudioRawFrame | TTSStoppedFrame> | null = null;
  #sendTask: Task<unknown> | null = null;
  // Utterance tracking for the realtime-paced send path (see
  // sendRealtimeAudioFrame/endRealtimeUtterance/resetRealtimeUtterance).
  #realtimeInferenceId: string | null = null;
  // The emotion last sent to the replica (see updateEmotion).
  #emotion: TavusEmotion | null = null;

  static {
    TavusTransportClient.prototype.setup = acquires("client")(
      TavusTransportClient.prototype.setup,
    ) as typeof TavusTransportClient.prototype.setup;
    TavusTransportClient.prototype.cleanup = releases("client")(
      TavusTransportClient.prototype.cleanup,
    ) as typeof TavusTransportClient.prototype.cleanup;
    TavusTransportClient.prototype.join = acquires("conversation")(
      TavusTransportClient.prototype.join,
    ) as typeof TavusTransportClient.prototype.join;
    TavusTransportClient.prototype.stop = releases("conversation")(
      TavusTransportClient.prototype.stop,
    ) as typeof TavusTransportClient.prototype.stop;
  }

  /** Initialize the Tavus transport client. */
  constructor(options: TavusTransportClientOptions) {
    this.#botName = options.botName;
    this.#params = options.params ?? new TavusParams();
    this.#api = new TavusApi(options.apiKey, options.fetch ?? null);
    this.#replicaId = options.replicaId;
    this.#personaId = options.personaId ?? "pipecat0";
    this.#callbacks = options.callbacks;
  }

  /** Initialize the conversation and return the room URL. */
  async #initialize(): Promise<string> {
    const response = await this.#api.createConversation(this.#replicaId, this.#personaId);
    this.#conversationId = response.conversation_id;
    return response.conversation_url;
  }

  /**
   * Setup the client and initialize the conversation.
   *
   * @param setup The frame processor setup configuration.
   */
  async setup(setup: FrameProcessorSetup): Promise<void> {
    this.#taskManager = setup.taskManager;
    try {
      const roomUrl = await this.#initialize();
      const handle =
        (eventName: string) =>
        (...args: unknown[]) =>
          this.#onHandleCallback(eventName, ...args);
      const dailyCallbacks = new DailyCallbacks({
        onActiveSpeakerChanged: handle("on_active_speaker_changed"),
        onJoined: (data: AnyDict) => this.#onJoined(data),
        onLeft: () => this.#onLeft(),
        onBeforeLeave: handle("on_before_leave"),
        onError: handle("on_error"),
        onAppMessage: handle("on_app_message"),
        onCallStateUpdated: handle("on_call_state_updated"),
        onClientConnected: handle("on_client_connected"),
        onClientDisconnected: handle("on_client_disconnected"),
        onDialinConnected: handle("on_dialin_connected"),
        onDialinReady: handle("on_dialin_ready"),
        onDialinStopped: handle("on_dialin_stopped"),
        onDialinError: handle("on_dialin_error"),
        onDialinWarning: handle("on_dialin_warning"),
        onDialoutAnswered: handle("on_dialout_answered"),
        onDialoutConnected: handle("on_dialout_connected"),
        onDialoutStopped: handle("on_dialout_stopped"),
        onDialoutError: handle("on_dialout_error"),
        onDialoutWarning: handle("on_dialout_warning"),
        onDtmfEvent: handle("on_dtmf_event"),
        onNetworkConnectionStatusUpdated: handle("on_network_connection_status_updated"),
        onParticipantJoined: this.#callbacks.onParticipantJoined,
        onParticipantLeft: this.#callbacks.onParticipantLeft,
        onParticipantUpdated: handle("on_participant_updated"),
        onTranscriptionMessage: handle("on_transcription_message"),
        onRecordingStarted: handle("on_recording_started"),
        onRecordingStopped: handle("on_recording_stopped"),
        onRecordingError: handle("on_recording_error"),
        onTranscriptionStopped: handle("on_transcription_stopped"),
        onTranscriptionError: handle("on_transcription_error"),
      });
      this.#client = new DailyTransportClient({
        roomUrl,
        token: null,
        botName: this.#botName,
        params: this.#params,
        callbacks: dailyCallbacks,
        transportName: "TavusPipecat",
      });
      await this.#client.setup(setup);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Failed to setup TavusTransportClient: ${e}`);
      await this.#endConversation();
    }
  }

  /** Cleanup client resources. */
  async cleanup(): Promise<void> {
    await this.#endConversation();
    if (!this.#client) {
      return;
    }

    try {
      await this.#client.cleanup();
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Exception during cleanup: ${e}`);
    }
  }

  /** Get the current conversation ID. */
  get conversationId(): string | null {
    return this.#conversationId;
  }

  /** Handle joined event. */
  async #onJoined(data: AnyDict): Promise<void> {
    logger.debug("TavusTransportClient joined!");
    await this.#callbacks.onJoined(data);
  }

  /** Handle left event. */
  async #onLeft(): Promise<void> {
    logger.debug("TavusTransportClient left!");
  }

  /** Handle generic callback events. */
  async #onHandleCallback(eventName: string, ...args: unknown[]): Promise<void> {
    let shown: string;
    try {
      shown = pyJsonDumps(args);
    } catch (e) {
      rethrowIfCancelled(e);
      shown = String(args);
    }
    logger.trace(`[Callback] ${eventName} called with args=${shown}`);
  }

  /**
   * Get the persona name from the API.
   *
   * @returns The name of the current persona.
   */
  async getPersonaName(): Promise<string> {
    return await this.#api.getPersonaName(this.#personaId);
  }

  /** Join the room hosting the conversation. */
  async join(): Promise<void> {
    if (!this.#client) {
      return;
    }

    await this.#client.join();
  }

  /**
   * Stop the client and end the conversation.
   *
   * Runs once the last of the transports sharing this client has stopped,
   * so the conversation outlives the audio the output transport is flushing.
   */
  async stop(): Promise<void> {
    if (!this.#client) {
      return;
    }

    await this.#client.leave();
    await this.#endConversation();
  }

  /**
   * End the Tavus conversation if one is active.
   *
   * Idempotent so it can run from both `stop()` and `cleanup()` without
   * ending the conversation twice.
   */
  async #endConversation(): Promise<void> {
    if (this.#conversationId === null) {
      return;
    }
    const conversationId = this.#conversationId;
    this.#conversationId = null;
    await this.#api.endConversation(conversationId);
  }

  /**
   * Capture video from a participant.
   *
   * @param participantId ID of the participant to capture video from.
   * @param callback Callback function to handle video frames.
   * @param framerate Desired framerate for video capture.
   * @param videoSource Video source to capture from.
   * @param colorFormat Color format for video frames.
   */
  async captureParticipantVideo(
    participantId: string,
    callback: Parameters<DailyTransportClient["captureParticipantVideo"]>[1],
    framerate = 30,
    videoSource = "camera",
    colorFormat = "RGB",
  ): Promise<void> {
    if (!this.#client) {
      return;
    }

    await this.#client.captureParticipantVideo(
      participantId,
      callback,
      framerate,
      videoSource,
      colorFormat,
    );
  }

  /**
   * Capture audio from a participant.
   *
   * @param participantId ID of the participant to capture audio from.
   * @param callback Callback function to handle audio data.
   * @param audioSource Audio source to capture from.
   * @param sampleRate Desired sample rate for audio capture.
   * @param callbackIntervalMs Interval between audio callbacks in milliseconds.
   */
  async captureParticipantAudio(
    participantId: string,
    callback: Parameters<DailyTransportClient["captureParticipantAudio"]>[1],
    audioSource = "microphone",
    sampleRate = 16000,
    callbackIntervalMs = 20,
  ): Promise<void> {
    if (!this.#client) {
      return;
    }

    await this.#client.captureParticipantAudio(
      participantId,
      callback,
      audioSource,
      sampleRate,
      callbackIntervalMs,
    );
  }

  /**
   * Send a message to participants.
   *
   * @param frame The message frame to send.
   */
  async sendMessage(
    frame: OutputTransportMessageFrame | OutputTransportMessageUrgentFrame,
  ): Promise<void> {
    if (this.#client === null) {
      return;
    }

    await this.#client.sendMessage(frame);
  }

  /**
   * Get the output sample rate.
   *
   * @returns The output sample rate in Hz.
   */
  get outSampleRate(): number {
    if (!this.#client) {
      // No client until setup() runs; 0 is what Daily reports before starting.
      return 0;
    }

    return this.#client.outSampleRate;
  }

  /**
   * Get the input sample rate.
   *
   * @returns The input sample rate in Hz.
   */
  get inSampleRate(): number {
    if (!this.#client) {
      return 0;
    }

    return this.#client.inSampleRate;
  }

  /** Send an interrupt message to the conversation. */
  async sendInterruptMessage(): Promise<void> {
    const transportFrame = new OutputTransportMessageUrgentFrame({
      message: {
        message_type: "conversation",
        event_type: "conversation.interrupt",
        conversation_id: this.#conversationId,
      },
    });
    await this.sendMessage(transportFrame);
  }

  /**
   * Set the replica's emotion to follow the delivery of the bot's speech.
   *
   * Sends `conversation.set_emotion` when the delivery maps to an emotion
   * other than the one last sent. Tavus applies it on arrival, not in step
   * with the audio it has buffered.
   *
   * @param delivery The delivery of a `TTSTextFrame`.
   */
  async updateEmotion(delivery: string[] | null): Promise<void> {
    const emotion = this.#deliveryEmotion(delivery);
    if (emotion === null || emotion === this.#emotion) {
      return;
    }
    this.#emotion = emotion;
    const transportFrame = new OutputTransportMessageUrgentFrame({
      message: {
        message_type: "conversation",
        event_type: "conversation.set_emotion",
        conversation_id: this.#conversationId,
        properties: { emotion },
      },
    });
    await this.sendMessage(transportFrame);
  }

  /** The emotion of a delivery's mood, neutral without one, or null to keep the current one. */
  #deliveryEmotion(delivery: string[] | null): TavusEmotion | null {
    if (delivery === null) {
      return null;
    }
    const mood = delivery.find(
      (name) => name !== EMPHASIS_DELIVERY && name !== SLOW_DELIVERY && name !== FAST_DELIVERY,
    );
    if (mood === undefined) {
      return TavusEmotion.NEUTRAL;
    }
    return Object.hasOwn(TAVUS_DELIVERY_EMOTIONS, mood)
      ? TAVUS_DELIVERY_EMOTIONS[mood]!
      : TavusEmotion.NEUTRAL;
  }

  /**
   * Base64-encode audio bytes and send as a conversation.echo app message.
   *
   * @param audio Raw PCM bytes at the client output sample rate, 16-bit mono.
   * @param done True when this is the final chunk for the current inference.
   * @param inferenceId Identifier tying all chunks of one utterance together.
   */
  async encodeAudioAndSend(
    audio: Uint8Array,
    done: boolean,
    inferenceId: string | null,
  ): Promise<void> {
    const audioBase64 = bytesToBase64(audio);
    const transportFrame = new OutputTransportMessageUrgentFrame({
      message: {
        message_type: "conversation",
        event_type: "conversation.echo",
        conversation_id: this.#conversationId,
        properties: {
          modality: "audio",
          inference_id: inferenceId,
          audio: audioBase64,
          done,
          sample_rate: this.outSampleRate,
        },
      },
    });
    await this.sendMessage(transportFrame);
  }

  /** Start the audio accumulation and send task. */
  async startSendTask(): Promise<void> {
    if (!this.#taskManager) {
      return;
    }

    if (!this.#sendTask) {
      this.#audioQueue = new Queue();
      this.#sendTask = this.#taskManager.createTask(
        () => this.#sendTaskHandler(),
        "TavusTransportClient::send_task",
      );
    }
  }

  /** Cancel the send task and discard any buffered audio. */
  async cancelSendTask(): Promise<void> {
    if (this.#sendTask && this.#taskManager) {
      await this.#taskManager.cancelTask(this.#sendTask);
      this.#sendTask = null;
      this.#audioQueue = null;
    }
    await this.#resampler.reset();
  }

  /**
   * Add an audio frame or end-of-utterance signal to the send queue.
   *
   * @param frame An audio frame, or TTSStoppedFrame signalling end of utterance.
   * @returns True if the frame was queued, False if the queue is not active.
   */
  async queueTtsFrame(frame: OutputAudioRawFrame | TTSStoppedFrame): Promise<boolean> {
    if (this.#audioQueue === null) {
      return false;
    }
    await this.#audioQueue.put(frame);
    return true;
  }

  /**
   * Send a single audio frame immediately, paced to real playback time.
   *
   * Used instead of the queue/send-task path when audio isn't sent faster than
   * realtime: the caller (TavusOutputTransport) already paces one frame at a time.
   *
   * @param frame The audio frame to send.
   * @returns True, since the message is sent synchronously.
   */
  async sendRealtimeAudioFrame(frame: OutputAudioRawFrame): Promise<boolean> {
    if (this.#realtimeInferenceId === null) {
      this.#realtimeInferenceId = String(frame.id);
    }
    await this.encodeAudioAndSend(frame.audio, false, this.#realtimeInferenceId);
    return true;
  }

  /** Close the current realtime utterance, if any, with a done marker. */
  async endRealtimeUtterance(): Promise<void> {
    if (this.#realtimeInferenceId === null) {
      return;
    }
    await this.#sendUtteranceDone(this.#realtimeInferenceId);
    this.#realtimeInferenceId = null;
  }

  /** Discard the current realtime utterance without sending a done marker. */
  resetRealtimeUtterance(): void {
    this.#realtimeInferenceId = null;
  }

  /** Send a 40ms silence frame with done=True to close an utterance. */
  async #sendUtteranceDone(inferenceId: string): Promise<void> {
    const doneSilence = new Uint8Array(Math.trunc((this.outSampleRate * 2) / 25));
    await this.encodeAudioAndSend(doneSilence, true, inferenceId);
  }

  /** Flush remaining buffered and resampled audio then send the done marker. */
  async #flushAndEndUtterance(audioBuffer: ByteBuffer, inferenceId: string): Promise<void> {
    audioBuffer.extend(await this.#resampler.flush());
    if (audioBuffer.length > 0) {
      await this.encodeAudioAndSend(audioBuffer.toBytes(), false, inferenceId);
      audioBuffer.clear();
    }
    await this.#sendUtteranceDone(inferenceId);
  }

  /**
   * Accumulate audio into chunks and send via conversation.echo.
   *
   * Derives inference_id from the first frame of each utterance. Accumulates
   * resampled audio until 100ms is reached, then sends with done=False.
   * Primary end-of-utterance signal: TTSStoppedFrame in the queue (queued by
   * TavusOutputTransport on BotStoppedSpeakingFrame, or by TavusVideoService on
   * TTSStoppedFrame). Fallback: BOT_VAD_STOP_FALLBACK_SECS timeout.
   */
  async #sendTaskHandler(): Promise<void> {
    // startSendTask() creates the queue before launching this task.
    const audioQueue = this.#audioQueue;
    if (audioQueue === null) {
      throw new Error("send task started without a queue");
    }

    const sampleRate = this.outSampleRate;
    const audioChunkBytes = Math.trunc(sampleRate * 2 * 0.1); // 100ms, 16-bit mono
    const audioBuffer = new ByteBuffer();
    let inferenceId: string | null = null;
    while (true) {
      try {
        const frame = await waitFor(() => audioQueue.get(), BOT_VAD_STOP_FALLBACK_SECS);
        if (frame instanceof TTSStoppedFrame) {
          // Primary end-of-utterance signal: flush and mark done.
          if (inferenceId) {
            await this.#flushAndEndUtterance(audioBuffer, inferenceId);
            inferenceId = null;
          }
        } else {
          if (inferenceId === null) {
            inferenceId = String(frame.id);
          }
          let audio = frame.audio;
          if (frame.sampleRate !== sampleRate) {
            audio = await this.#resampler.resample(audio, frame.sampleRate, sampleRate);
          }
          audioBuffer.extend(audio);
          while (audioBuffer.length >= audioChunkBytes) {
            const chunk = audioBuffer.take(audioChunkBytes);
            await this.encodeAudioAndSend(chunk, false, inferenceId);
          }
        }
        audioQueue.taskDone();
      } catch (e) {
        if (!(e instanceof TimeoutError)) {
          throw e;
        }
        // Fallback: no frames received, flush if mid-utterance.
        if (!inferenceId) {
          continue;
        }
        await this.#flushAndEndUtterance(audioBuffer, inferenceId);
        inferenceId = null;
      }
    }
  }

  /**
   * Update subscription settings for participants.
   *
   * @param options.participantSettings Per-participant subscription settings.
   * @param options.profileSettings Global subscription profile settings.
   */
  async updateSubscriptions(
    options: { participantSettings?: AnyDict | null; profileSettings?: AnyDict | null } = {},
  ): Promise<void> {
    if (!this.#client) {
      return;
    }

    await this.#client.updateSubscriptions({
      participantSettings: options.participantSettings ?? null,
      profileSettings: options.profileSettings ?? null,
    });
  }

  /**
   * Register an audio destination for output.
   *
   * @param destination The destination identifier to register.
   * @param options.autoSilence If true, the audio source inserts silence when no audio is
   *   available. If false, the source waits for audio data. Defaults to true.
   */
  async registerAudioDestination(
    destination: string,
    options: { autoSilence?: boolean } = {},
  ): Promise<void> {
    if (!this.#client) {
      return;
    }

    await this.#client.registerAudioDestination(destination, options.autoSilence ?? true);
  }
}

/**
 * Input transport for receiving audio and events from Tavus conversations.
 *
 * Handles incoming audio streams from participants and manages audio capture
 * from the Daily room connected to the Tavus conversation.
 */
export class TavusInputTransport extends BaseInputTransport {
  protected _client: TavusTransportClient;
  protected _tavusParams: TransportParams;

  /**
   * Initialize the Tavus input transport.
   *
   * @param client The Tavus transport client instance.
   * @param params Transport configuration parameters.
   * @param options Additional options passed to the parent class.
   */
  constructor(
    client: TavusTransportClient,
    params: TransportParams,
    options: FrameProcessorOptions = {},
  ) {
    super(params, options);
    this._client = client;
    this._tavusParams = params;
  }

  /**
   * Setup the input transport.
   *
   * @param setup The frame processor setup configuration.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);

    await this._client.setup(setup);
    await this._client.join();
  }

  /** Cleanup input transport resources. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._client.cleanup();
  }

  /**
   * Start the input transport.
   *
   * @param frame The start frame containing initialization parameters.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    await this.setTransportReady(frame);
  }

  /**
   * Stop the input transport.
   *
   * @param frame The end frame signaling transport shutdown.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._client.stop();
  }

  /**
   * Cancel the input transport.
   *
   * @param frame The cancel frame signaling immediate cancellation.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._client.stop();
  }

  /**
   * Start capturing audio from a participant.
   *
   * @param participant The participant to capture audio from.
   */
  async startCapturingAudio(participant: AnyDict): Promise<void> {
    if (this._tavusParams.audioInEnabled) {
      logger.info(`TavusTransportClient start capturing audio for participant ${participant.id}`);
      await this._client.captureParticipantAudio(
        participant.id,
        (participantId: string, audio: TavusAudioData, audioSource: string) =>
          this.#onParticipantAudioData(participantId, audio, audioSource),
        undefined,
        this._client.inSampleRate,
      );
    }
  }

  /** Handle received participant audio data. */
  async #onParticipantAudioData(
    _participantId: string,
    audio: TavusAudioData,
    audioSource: string,
  ): Promise<void> {
    const frame = new InputAudioRawFrame({
      audio: audio.audioFrames,
      sampleRate: audio.sampleRate,
      numChannels: audio.numChannels,
    });
    frame.transportSource = audioSource;
    await this.pushAudioFrame(frame);
  }
}

/**
 * Output transport for sending audio and events to Tavus conversations.
 *
 * Handles outgoing audio streams to participants and manages the custom
 * audio track expected by the Tavus platform.
 */
export class TavusOutputTransport extends BaseOutputTransport {
  protected _client: TavusTransportClient;
  protected _tavusParams: TavusParams;

  // Pacing state used when audio isn't sent faster than realtime (see
  // #writeAudioFrame/#writeAudioSleep).
  #sendInterval = 0;
  #nextSendTime = 0;

  /**
   * Initialize the Tavus output transport.
   *
   * @param client The Tavus transport client instance.
   * @param params Transport configuration parameters.
   * @param options Additional options passed to the parent class.
   */
  constructor(
    client: TavusTransportClient,
    params: TavusParams,
    options: FrameProcessorOptions = {},
  ) {
    super(params, options);
    this._client = client;
    this._tavusParams = params;
  }

  /**
   * The media this transport sends to the user.
   *
   * The Tavus avatar publishes its video to the room itself, so the user
   * receives bot video even though this transport sends none.
   *
   * @returns The `audioOut` capability, with `videoOut` set.
   */
  override get capabilities(): BotCapabilities {
    return super.capabilities.override(new BotCapabilities({ videoOut: true }));
  }

  /**
   * Setup the output transport.
   *
   * @param setup The frame processor setup configuration.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    const warning = tavusPolicyWarning(setup.expressionPolicy);
    if (warning) {
      logger.warning(`${this}: ${warning}`);
    }

    await this._client.setup(setup);
    await this._client.join();
  }

  /** Cleanup output transport resources. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._client.cleanup();
  }

  /**
   * Signal end of utterance when bot stops speaking, and follow the bot's delivery.
   *
   * A `TTSTextFrame` with a presentation timestamp reaches here when the
   * transport's clock releases it, as its words are heard, so the replica's
   * emotion changes in step with the audio.
   */
  override async pushFrame(
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    if (direction === FrameDirection.DOWNSTREAM && frame instanceof TTSTextFrame) {
      await this._client.updateEmotion(frame.delivery);
    }
    if (direction === FrameDirection.DOWNSTREAM && frame instanceof BotStoppedSpeakingFrame) {
      // Handle BotStoppedSpeakingFrame because, by the time it is received, the base output transport
      // has already sent all audio frames via writeFrame(). At this point it is safe to mark
      // the utterance as done.
      if (this._tavusParams.audioOutSkipPacing) {
        await this._client.queueTtsFrame(new TTSStoppedFrame());
      } else {
        await this._client.endRealtimeUtterance();
      }
    }
    await super.pushFrame(frame, direction);
  }

  /**
   * Start the output transport.
   *
   * @param frame The start frame containing initialization parameters.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);

    if (this._tavusParams.audioOutSkipPacing) {
      await this._client.startSendTask();
    } else {
      const bytesPerSecond = this._client.outSampleRate * this._tavusParams.audioOutChannels * 2;
      this.#sendInterval = this.audioChunkSize / bytesPerSecond;
      this.#nextSendTime = 0;
    }

    await this.setTransportReady(frame);
  }

  /**
   * Stop the output transport.
   *
   * @param frame The end frame signaling transport shutdown.
   */
  override async stop(frame: EndFrame): Promise<void> {
    if (this._tavusParams.audioOutSkipPacing) {
      await this._client.cancelSendTask();
    }
    await super.stop(frame);
    await this._client.stop();
  }

  /**
   * Cancel the output transport.
   *
   * @param frame The cancel frame signaling immediate cancellation.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    if (this._tavusParams.audioOutSkipPacing) {
      await this._client.cancelSendTask();
    }
    await super.cancel(frame);
    await this._client.stop();
  }

  /**
   * Send a message to participants.
   *
   * @param frame The message frame to send.
   */
  protected async _sendMessage(
    frame: OutputTransportMessageFrame | OutputTransportMessageUrgentFrame,
  ): Promise<void> {
    await this._client.sendMessage(frame);
  }

  /**
   * Process frames and handle interruptions.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame flow in the pipeline.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof InterruptionFrame) {
      await this.#handleInterruptions();
    }
  }

  /** Handle interruption events by discarding buffered audio and sending interrupt message. */
  async #handleInterruptions(): Promise<void> {
    if (this._tavusParams.audioOutSkipPacing) {
      await this._client.cancelSendTask();
      await this._client.sendInterruptMessage();
      await this._client.startSendTask();
    } else {
      this._client.resetRealtimeUtterance();
      this.#nextSendTime = 0;
      await this._client.sendInterruptMessage();
    }
  }

  /**
   * Write audio frames and transport messages to Tavus.
   *
   * @param frame The frame to write.
   * @returns Whether the transport took the frame.
   */
  override async writeFrame(frame: Frame): Promise<boolean> {
    let written = false;
    if (frame instanceof OutputAudioRawFrame) {
      written = await this.#writeAudioFrame(frame);
    } else if (
      frame instanceof OutputTransportMessageFrame ||
      frame instanceof OutputTransportMessageUrgentFrame
    ) {
      await this._sendMessage(frame);
      written = true;
    }
    return written;
  }

  /**
   * Send an audio frame via app message.
   *
   * @param frame The audio frame to write.
   * @returns True if the frame was sent (or queued) successfully.
   */
  async #writeAudioFrame(frame: OutputAudioRawFrame): Promise<boolean> {
    if (this._tavusParams.audioOutSkipPacing) {
      return await this._client.queueTtsFrame(frame);
    }

    const sent = await this._client.sendRealtimeAudioFrame(frame);
    await this.#writeAudioSleep();
    return sent;
  }

  /** Simulate real playback timing so audio is sent at roughly realtime pace. */
  async #writeAudioSleep(): Promise<void> {
    const currentTime = monotonic();
    const sleepDuration = Math.max(0, this.#nextSendTime - currentTime);
    await sleep(sleepDuration);
    if (sleepDuration === 0) {
      this.#nextSendTime = monotonic() + this.#sendInterval;
    } else {
      this.#nextSendTime += this.#sendInterval;
    }
  }
}

export interface TavusTransportOptions {
  /** The name of the Pipecat bot. */
  botName: string;
  /** The fetch function used for async HTTP requests (default: the global `fetch`). */
  fetch?: TavusFetch | null;
  /** Tavus API key for authentication. */
  apiKey: string;
  /** ID of the replica model used for voice generation. */
  replicaId: string;
  /**
   * ID of the Tavus persona. Defaults to "pipecat0", which signals Tavus to use the
   * TTS voice of the Pipecat bot instead of a Tavus persona voice, and to expect
   * audio over the `conversation.echo` app message API.
   */
  personaId?: string;
  /** Optional Tavus-specific configuration parameters. */
  params?: TavusParams | null;
  /** Optional name for the input transport. */
  inputName?: string | null;
  /** Optional name for the output transport. */
  outputName?: string | null;
}

/**
 * Transport implementation for Tavus video calls.
 *
 * When used, the Pipecat bot joins the same virtual room as the Tavus Avatar and the user.
 * This is achieved by using `TavusTransportClient`, which initiates the conversation via
 * `TavusApi` and obtains a room URL that all participants connect to.
 *
 * Event handlers available:
 *
 * - on_connected(transport, data): Bot connected to the room
 * - on_client_connected(transport, participant): Participant connected to the session
 * - on_client_disconnected(transport, participant): Participant disconnected from the session
 *
 * @example
 * transport.eventHandler("on_client_connected", async (transport, participant) => {
 *   // ...
 * });
 */
export class TavusTransport extends BaseTransport {
  #params: TavusParams;
  #client: TavusTransportClient;
  #input: TavusInputTransport | null = null;
  #output: TavusOutputTransport | null = null;
  #tavusParticipantId: string | null = null;

  /** Initialize the Tavus transport. */
  constructor(options: TavusTransportOptions) {
    const params = options.params ?? new TavusParams();
    super({ inputName: options.inputName ?? null, outputName: options.outputName ?? null });
    this.#params = params;

    const callbacks = new TavusCallbacks({
      onJoined: (data) => this.#onJoined(data),
      onParticipantJoined: (participant) => this.#onParticipantJoined(participant),
      onParticipantLeft: (participant, reason) => this.#onParticipantLeft(participant, reason),
    });
    this.#client = new TavusTransportClient({
      botName: options.botName,
      callbacks,
      apiKey: options.apiKey,
      replicaId: options.replicaId,
      personaId: options.personaId ?? "pipecat0",
      fetch: options.fetch ?? null,
      params,
    });

    // Register supported handlers. The user will only be able to register
    // these handlers.
    this._registerEventHandler("on_connected");
    this._registerEventHandler("on_client_connected");
    this._registerEventHandler("on_client_disconnected");
  }

  /** Handle bot joined room event. */
  async #onJoined(data: AnyDict): Promise<void> {
    await this._callEventHandler("on_connected", data);
    if (this.#input) {
      await this.#input.pushFrame(new BotConnectedFrame());
    }
  }

  /** Handle participant left events. */
  async #onParticipantLeft(participant: AnyDict, _reason: string): Promise<void> {
    const personaName = await this.#client.getPersonaName();
    if ((participant.info?.userName ?? "") !== personaName) {
      await this.#onClientDisconnected(participant);
    }
  }

  /** Handle participant joined events. */
  async #onParticipantJoined(participant: AnyDict): Promise<void> {
    // get persona, look up persona_name, set this as the bot name to ignore
    const personaName = await this.#client.getPersonaName();

    // Ignore the Tavus replica's microphone
    if ((participant.info?.userName ?? "") === personaName) {
      this.#tavusParticipantId = participant.id;
    } else {
      await this.#onClientConnected(participant);
      if (this.#tavusParticipantId) {
        logger.debug(`Ignoring ${this.#tavusParticipantId}'s microphone`);
        await this.updateSubscriptions({
          participantSettings: {
            [this.#tavusParticipantId]: {
              media: { microphone: "unsubscribed" },
            },
          },
        });
      }
      if (this.#input) {
        await this.#input.startCapturingAudio(participant);
      }
    }
  }

  /**
   * Update subscription settings for participants.
   *
   * @param options.participantSettings Per-participant subscription settings.
   * @param options.profileSettings Global subscription profile settings.
   */
  async updateSubscriptions(
    options: { participantSettings?: AnyDict | null; profileSettings?: AnyDict | null } = {},
  ): Promise<void> {
    await this.#client.updateSubscriptions({
      participantSettings: options.participantSettings ?? null,
      profileSettings: options.profileSettings ?? null,
    });
  }

  /**
   * Get the input transport for receiving media and events.
   *
   * @returns The Tavus input transport instance.
   */
  input(): FrameProcessor {
    if (!this.#input) {
      this.#input = new TavusInputTransport(this.#client, this.#params);
    }
    return this.#input;
  }

  /**
   * Get the output transport for sending media and events.
   *
   * @returns The Tavus output transport instance.
   */
  output(): FrameProcessor {
    if (!this.#output) {
      this.#output = new TavusOutputTransport(this.#client, this.#params);
    }
    return this.#output;
  }

  /** Handle client connected events. */
  async #onClientConnected(participant: unknown): Promise<void> {
    await this._callEventHandler("on_client_connected", participant);
    if (this.#input) {
      await this.#input.pushFrame(new ClientConnectedFrame());
    }
  }

  /** Handle client disconnected events. */
  async #onClientDisconnected(participant: unknown): Promise<void> {
    await this._callEventHandler("on_client_disconnected", participant);
  }
}
