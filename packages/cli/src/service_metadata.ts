// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/cli/registry/service_metadata.py

/**
 * SERVICE METADATA REGISTRY: the source of truth for the services `pipedog init` offers.
 *
 * To add a service: add a `ServiceDefinition` to the right list below, its constructor to
 * `_configs.ts` and its imports to `_imports.ts`. `test/test_service_registry.test.ts` fails until
 * the three agree, the service exists in the workspace package it names, and the docs'
 * `apps/docs/data/providers.ts` doesn't list a ported service that is neither offered here nor
 * explained in `NOT_OFFERED`. `test/e2e` type-checks a generated bot for every service.
 *
 * DIVERGENCE: upstream lists every Pipecat service, whether or not it is installed. This list is
 * limited to what pipedog has ported, so a service that isn't ported can't be offered (Daily,
 * the Deepgram and NVIDIA SageMaker variants, NVIDIA Riva STT and TTS, ...). Pipecat Cloud,
 * Daily PSTN, Twilio + Daily SIP and Krisp aren't offered either; they have no pipedog
 * counterpart. Upstream's `package` field (`pipecat-ai[deepgram]`, a PyPI extra) is an npm
 * package here.
 *
 * For operations on services, use `ServiceLoader` from `service_loader.ts`.
 */

import { COMPATIBLE_LLMS, SERVICE_CONFIGS } from "./_configs.ts";
import { BASE_IMPORTS, FEATURE_IMPORTS, IMPORTS } from "./_imports.ts";

export const DEFAULT_SYSTEM_INSTRUCTION =
  "You are a helpful assistant in a voice conversation. Your responses will be spoken aloud, so avoid emojis, bullet points, or other formatting that can't be spoken. Respond to what the user said in a creative, helpful, and brief way.";

/** The kinds of service the registry lists. */
export type ServiceType = "transport" | "stt" | "llm" | "tts" | "realtime" | "video";
/** What the bot talks over: a browser or app (WebRTC, WebSocket), or the phone network. */
export type BotType = "web" | "telephony";

/** An environment variable a service reads, for `.env.example` and the generated bot's startup check. */
export interface EnvVarDefinition {
  name: string;
  /** What it is, and where to get it. */
  description?: string;
  /** Whether the bot can't work without it. */
  required: boolean;
  /** The value the generated bot uses when it isn't set. */
  default?: string;
}

export interface ServiceDefinitionOptions {
  value: string;
  label: string;
  /** The npm package. */
  pkg: string;
  /** The classes the bot imports for this service (informational, and checked by the tests). */
  className?: string[] | null;
  /**
   * The environment variables the service reads. Left out, they are read from the service's
   * config in `_configs.ts` (`ServiceLoader.getEnvVars`).
   */
  envVars?: EnvVarDefinition[] | null;
  /**
   * Other third-party npm packages a bot using this service installs, with their version ranges.
   * The `@pipedog/*` packages the bot imports are found from its imports.
   */
  extraDependencies?: Record<string, string> | null;
  /** A note shown in `--list-options` output and the generated README (a runtime limit, say). */
  note?: string | null;
  /**
   * The npm package a generated web client installs to connect over this transport
   * (`@pipecat-ai/small-webrtc-transport`), with its version range in `clientPackageVersion`.
   * Only web transports have one.
   */
  clientPackage?: string | null;
  clientPackageVersion?: string | null;
}

/**
 * Service metadata definition.
 *
 * Upstream's `include_params`, `settings_params`, `manual_config`, `additional_imports` and
 * `param_defaults` shaped the generated Python; here the constructor expression is written out
 * in `_configs.ts`, so they have no counterpart.
 */
export class ServiceDefinition {
  /** Service identifier (`"openai_llm"`). */
  readonly value: string;
  /** Human-readable name (`"OpenAI"`). */
  readonly label: string;
  /** The npm package (`"@pipedog/openai"`); upstream's `package`, a PyPI requirement. */
  readonly pkg: string;
  readonly className: string[] | null;
  readonly envVars: EnvVarDefinition[] | null;
  readonly extraDependencies: Record<string, string> | null;
  readonly note: string | null;
  readonly clientPackage: string | null;
  readonly clientPackageVersion: string | null;

  constructor(options: ServiceDefinitionOptions) {
    // Validate service definition after initialization.
    if (!options.value) throw new Error("Service must have a value");
    if (!options.label) throw new Error("Service must have a label");
    if (!options.pkg) throw new Error("Service must have a package");
    if (Boolean(options.clientPackage) !== Boolean(options.clientPackageVersion)) {
      throw new Error("clientPackage and clientPackageVersion go together");
    }
    this.value = options.value;
    this.label = options.label;
    this.pkg = options.pkg;
    this.className = options.className ?? null;
    this.envVars = options.envVars ?? null;
    this.extraDependencies = options.extraDependencies ?? null;
    this.note = options.note ?? null;
    this.clientPackage = options.clientPackage ?? null;
    this.clientPackageVersion = options.clientPackageVersion ?? null;
  }
}

const svc = (
  value: string,
  label: string,
  pkg: string,
  className: string[],
  rest: Partial<ServiceDefinitionOptions> = {},
) => new ServiceDefinition({ value, label, pkg, className, ...rest });

/**
 * Feature definitions: the classes and functions each optional feature imports.
 * `ServiceLoader.getImportsForServices` adds the matching `FEATURE_IMPORTS`.
 */
export const FEATURE_DEFINITIONS: Record<string, string[]> = {
  recording: ["AudioBufferProcessor", "mkdir", "writeFile"],
  transcription: ["AssistantTurnStoppedMessage", "UserTurnStoppedMessage"],
  vad: ["SileroVADAnalyzer"],
  pipeline: ["Pipeline", "WorkerRunner", "PipelineParams", "PipelineWorker"],
  context: ["LLMContext", "LLMContextAggregatorPair", "LLMUserAggregatorParams"],
  runner: ["RunnerArguments", "createTransport"],
  // Queued on connect to kick off the conversation.
  llm_run_frame: ["LLMRunFrame"],
  observability: ["setupTracing", "OTLPTraceExporter"],
  // The "eval" transport entry (`--eval`) needs EvalTransportParams so `pipedog eval`
  // can drive the generated bot for behavioral evals.
  eval: ["EvalTransportParams"],
  // Video input on a SmallWebRTC transport captures its sources from videoInSources.
  video_in_sources: ["VideoInSourceParams"],
};

/**
 * Ported services the registry doesn't offer, by class name, with the reason. The test compares
 * `apps/docs/data/providers.ts` against the registry: a ported service must be offered or be here.
 */
export const NOT_OFFERED: Record<string, string> = {
  OpenAIResponsesHttpLLMService: "the HTTP variant of OpenAIResponsesLLMService, which is offered",
  AWSAgentCoreProcessor:
    "a processor for an AWS agent runtime (it needs an agent ARN), not a model",
  LangchainProcessor: "a processor around your own LangChain chain, not a model",
  SageMakerBidiClient: "a client other services build on, not a service",
  BaseWhisperSTTService: "a base class (use OpenAI, Groq or Together speech-to-text)",
  OpenAILiveLLMService: "needs a second, delegated LLM service that has to be configured by hand",
  GoogleHttpTTSService: "the HTTP variant of GoogleTTSService, which is offered",
  DeepgramHttpTTSService: "the HTTP variant of DeepgramTTSService, which is offered",
  CartesiaHttpTTSService: "the HTTP variant of CartesiaTTSService, which is offered",
  ElevenLabsHttpTTSService: "the HTTP variant of ElevenLabsTTSService, which is offered",
  RimeHttpTTSService: "the HTTP variant of RimeTTSService, which is offered",
  XAIHttpTTSService: "the HTTP variant of XAITTSService, which is offered",
  SarvamHttpTTSService: "the HTTP variant of SarvamTTSService, which is offered",
  InworldHttpTTSService: "the HTTP variant of InworldTTSService, which is offered",
  AzureHttpTTSService: "the HTTP variant of AzureTTSService, which is offered",
  AssemblyAISyncSTTService: "the sync HTTP variant of AssemblyAISTTService, which is offered",
  NeuphonicHttpTTSService: "the HTTP variant of NeuphonicTTSService, which is offered",
  AsyncAIHttpTTSService: "the HTTP variant of AsyncAITTSService, which is offered",
  BlandHttpTTSService: "the HTTP variant of BlandTTSService, which is offered",
  WorkersAINova3STTService:
    "the Nova-3 variant on Workers AI; the Flux and Whisper services on Workers AI are offered",
  WorkersAIAuraHttpTTSService: "the HTTP variant of WorkersAIAuraTTSService, which is offered",
  WorkersAIMeloTTSService: "needs an MP3 decoder passed in by hand",
  HeyGenTransport: "a transport, not a video service (HeyGenVideoService is offered)",
  WhisperSTTServiceMLX:
    "upstream doesn't offer it either; in pipedog it runs the same ONNX engine as WhisperSTTService, which is offered",
  NvidiaOmniLLMService:
    "upstream doesn't offer it either; it hears the user itself, so it replaces the STT service and needs a pipeline of its own",
  PiperHttpTTSService:
    "needs a separately run Piper HTTP server (PiperTTSService, which runs Piper in process, is offered)",
};

export class ServiceRegistry {
  /** Service configs, from `_configs.ts`. */
  static readonly SERVICE_CONFIGS = SERVICE_CONFIGS;
  /** Imports per service, from `_imports.ts`. */
  static readonly IMPORTS = IMPORTS;
  static readonly FEATURE_IMPORTS = FEATURE_IMPORTS;
  static readonly BASE_IMPORTS = BASE_IMPORTS;
  static readonly FEATURE_DEFINITIONS = FEATURE_DEFINITIONS;
  static readonly NOT_OFFERED = NOT_OFFERED;

  /** Web/mobile transports. */
  static readonly WEBRTC_TRANSPORTS: ServiceDefinition[] = [
    svc("smallwebrtc", "SmallWebRTC", "@pipedog/transport-smallwebrtc", ["TransportParams"], {
      clientPackage: "@pipecat-ai/small-webrtc-transport",
      clientPackageVersion: "^1.10.8",
      envVars: [],
    }),
    svc(
      "websocket",
      "WebSocket",
      "@pipedog/transport-websocket",
      ["FastAPIWebsocketParams", "ProtobufFrameSerializer"],
      {
        clientPackage: "@pipecat-ai/websocket-transport",
        clientPackageVersion: "^1.7.2",
        envVars: [],
      },
    ),
    svc("livekit", "LiveKit (WebRTC)", "@pipedog/transport-livekit", ["LiveKitParams"], {
      clientPackage: "@pipecat-ai/livekit-transport",
      clientPackageVersion: "^1.0.0",
      extraDependencies: { "@livekit/rtc-node": "^1.1.0" },
      note: "Runs on Bun and Node: LiveKit's media SDK is a native addon (no Workers or Deno).",
      envVars: [
        {
          name: "LIVEKIT_URL",
          description: "Your LiveKit server URL (wss://...)",
          required: true,
        },
        { name: "LIVEKIT_API_KEY", required: true },
        { name: "LIVEKIT_API_SECRET", required: true },
        {
          name: "LIVEKIT_ROOM_NAME",
          description: "Leave out to create a new room per session",
          required: false,
        },
      ],
    }),
  ];

  /**
   * Web transports that carry video. Video input, video output and avatar services are offered
   * only when one of these is the main transport. (Upstream also lists `daily`, not offered.)
   */
  static readonly VIDEO_TRANSPORTS: ReadonlySet<string> = new Set(["livekit", "smallwebrtc"]);

  /** Telephony transports. The runner reads each provider's handshake and sets the serializer. */
  static readonly TELEPHONY_TRANSPORTS: ServiceDefinition[] = [
    svc("twilio", "Twilio", "@pipedog/serializer-twilio", ["FastAPIWebsocketParams"], {
      envVars: [
        {
          name: "TWILIO_ACCOUNT_SID",
          description: "Twilio console. Lets the bot hang up the call",
          required: false,
        },
        { name: "TWILIO_AUTH_TOKEN", description: "Twilio console", required: false },
      ],
    }),
    svc("telnyx", "Telnyx", "@pipedog/serializer-telnyx", ["FastAPIWebsocketParams"], {
      envVars: [
        {
          name: "TELNYX_API_KEY",
          description: "Telnyx portal. Lets the bot hang up the call",
          required: false,
        },
      ],
    }),
    svc("plivo", "Plivo", "@pipedog/serializer-plivo", ["FastAPIWebsocketParams"], {
      envVars: [
        {
          name: "PLIVO_AUTH_ID",
          description: "Plivo console. Lets the bot hang up the call",
          required: false,
        },
        { name: "PLIVO_AUTH_TOKEN", description: "Plivo console", required: false },
      ],
    }),
    svc("exotel", "Exotel", "@pipedog/serializer-exotel", ["FastAPIWebsocketParams"], {
      envVars: [],
    }),
  ];

  /** Speech-to-text services (cascade mode). */
  static readonly STT_SERVICES: ServiceDefinition[] = [
    svc("aws_transcribe_stt", "AWS Transcribe", "@pipedog/aws", ["AWSTranscribeSTTService"]),
    svc("azure_stt", "Azure Speech", "@pipedog/azure", ["AzureSTTService"]),
    svc("cartesia_stt", "Cartesia", "@pipedog/cartesia", ["CartesiaSTTService"]),
    svc("cartesia_turns_stt", "Cartesia Turns", "@pipedog/cartesia", ["CartesiaTurnsSTTService"]),
    svc("cloudflare_flux_stt", "Cloudflare Workers AI (Flux)", "@pipedog/cloudflare", [
      "WorkersAIFluxSTTService",
    ]),
    svc("cloudflare_whisper_stt", "Cloudflare Workers AI (Whisper)", "@pipedog/cloudflare", [
      "WorkersAIWhisperSTTService",
    ]),
    svc("assemblyai_stt", "AssemblyAI", "@pipedog/assemblyai", ["AssemblyAISTTService"]),
    svc("deepgram_stt", "Deepgram", "@pipedog/deepgram", ["DeepgramSTTService"]),
    svc("deepgram_flux_stt", "Deepgram Flux", "@pipedog/deepgram", ["DeepgramFluxSTTService"]),
    svc("elevenlabs_stt", "ElevenLabs", "@pipedog/elevenlabs", ["ElevenLabsSTTService"]),
    svc("elevenlabs_realtime_stt", "ElevenLabs Realtime", "@pipedog/elevenlabs", [
      "ElevenLabsRealtimeSTTService",
    ]),
    svc("gladia_stt", "Gladia", "@pipedog/gladia", ["GladiaSTTService"]),
    svc("gemini_stt", "Gemini Transcribe Live", "@pipedog/google", ["GeminiSTTService"]),
    svc("google_stt", "Google Speech-to-Text", "@pipedog/google", ["GoogleSTTService"], {
      note: "Uses Google's gRPC Node SDK: runs on Bun and Node, not on Workers.",
    }),
    svc("gradium_stt", "Gradium", "@pipedog/gradium", ["GradiumSTTService"]),
    svc("groq_stt", "Groq (Whisper)", "@pipedog/groq", ["GroqSTTService"]),
    svc("meta_stt", "Meta", "@pipedog/meta", ["MetaSTTService"]),
    svc("mistral_stt", "Mistral", "@pipedog/mistral", ["MistralSTTService"]),
    svc("moonshine_stt", "Moonshine", "@pipedog/moonshine", ["MoonshineSTTService"], {
      extraDependencies: { "onnxruntime-node": "^1.30.0" },
      note: "Runs the model locally (downloaded on first use into ~/.cache/pipedog): Bun, Node and Deno, not Workers.",
    }),
    svc("openai_stt", "OpenAI (Whisper)", "@pipedog/openai", ["OpenAISTTService"]),
    svc("openai_realtime_stt", "OpenAI Realtime", "@pipedog/openai", ["OpenAIRealtimeSTTService"]),
    svc("soniox_stt", "Soniox", "@pipedog/soniox", ["SonioxSTTService"]),
    svc("speechmatics_stt", "Speechmatics", "@pipedog/speechmatics", ["SpeechmaticsSTTService"]),
    svc("sarvam_stt", "Sarvam AI", "@pipedog/sarvam", ["SarvamSTTService"]),
    svc("sarvam_realtime_stt", "Sarvam AI Realtime", "@pipedog/sarvam", [
      "SarvamRealtimeSTTService",
    ]),
    svc("smallest_stt", "Smallest AI", "@pipedog/smallest", ["SmallestSTTService"]),
    svc("together_stt", "Together AI", "@pipedog/together", ["TogetherSTTService"]),
    svc("funasr_stt", "FunASR (Local)", "@pipedog/funasr", ["FunASRSTTService"], {
      note: "Runs the SenseVoice model locally (downloaded on first use into ~/.cache/pipedog/funasr): Bun, Node and Deno, not Workers.",
    }),
    svc("whisper_stt", "Whisper (Local)", "@pipedog/whisper", ["WhisperSTTService"], {
      extraDependencies: { "onnxruntime-node": "^1.30.0" },
      note: "Runs the model locally (downloaded on first use into ~/.cache/pipedog): Bun, Node and Deno, not Workers.",
    }),
    svc("xai_stt", "xAI", "@pipedog/xai", ["XAISTTService"]),
    svc("zoom_ai_stt", "Zoom AI", "@pipedog/zoom-ai", ["ZoomAISTTService"]),
  ];

  /** LLM services (cascade mode). */
  static readonly LLM_SERVICES: ServiceDefinition[] = [
    svc("anthropic_llm", "Anthropic Claude", "@pipedog/anthropic", ["AnthropicLLMService"]),
    svc("ai_sdk_llm", "Vercel AI SDK", "@pipedog/ai-sdk", ["AISDKLLMService"], {
      extraDependencies: { ai: "^7.0.133", zod: "^4.6.5" },
      envVars: [
        {
          name: "AI_GATEWAY_API_KEY",
          description:
            "https://vercel.com/docs/ai-gateway (or swap the model ID for a provider package's model)",
          required: true,
        },
        {
          name: "AI_SDK_MODEL",
          description: "an AI Gateway model ID",
          required: false,
          default: "google/gemini-3.5-flash-lite",
        },
      ],
      note: "Model IDs go through the AI Gateway; any AI SDK provider's model (@ai-sdk/openai, @ai-sdk/google, Ollama, ...) works in their place.",
    }),
    svc("aws_bedrock_llm", "AWS Bedrock", "@pipedog/aws", ["AWSBedrockLLMService"]),
    svc("azure_llm", "Azure OpenAI", "@pipedog/azure", ["AzureLLMService"]),
    svc("cloudflare_llm", "Cloudflare Workers AI", "@pipedog/cloudflare", ["WorkersAILLMService"]),
    svc("google_gemini_llm", "Google Gemini", "@pipedog/google", ["GoogleLLMService"]),
    svc("google_vertex_llm", "Google Vertex AI", "@pipedog/google", ["GoogleVertexLLMService"], {
      note: "Uses Google's Node SDK for credentials: runs on Bun and Node.",
    }),
    svc("nvidia_llm", "NVIDIA", "@pipedog/nvidia", ["NvidiaLLMService"]),
    svc("openai_llm", "OpenAI", "@pipedog/openai", ["OpenAILLMService"]),
    svc("openai_responses_llm", "OpenAI Responses", "@pipedog/openai", [
      "OpenAIResponsesLLMService",
    ]),
    svc("perplexity_llm", "Perplexity", "@pipedog/perplexity", ["PerplexityAgentHttpLLMService"]),
    // The OpenAI-compatible services, one package each.
    ...COMPATIBLE_LLMS.map((l) => svc(l.value, l.label, l.pkg, [l.cls])),
  ].sort((a, b) => a.label.localeCompare(b.label));

  /** Text-to-speech services (cascade mode). */
  static readonly TTS_SERVICES: ServiceDefinition[] = [
    svc("assemblyai_tts", "AssemblyAI", "@pipedog/assemblyai", ["AssemblyAITTSService"]),
    svc("asyncai_tts", "Async", "@pipedog/asyncai", ["AsyncAITTSService"]),
    svc("aws_polly_tts", "AWS Polly", "@pipedog/aws", ["AWSPollyTTSService"]),
    svc("azure_tts", "Azure TTS", "@pipedog/azure", ["AzureTTSService"]),
    svc("bland_tts", "Bland", "@pipedog/bland", ["BlandTTSService"]),
    svc("camb_tts", "Camb.ai", "@pipedog/camb", ["CambTTSService"]),
    svc("cartesia_tts", "Cartesia", "@pipedog/cartesia", ["CartesiaTTSService"]),
    svc("cloudflare_aura_tts", "Cloudflare Workers AI (Aura)", "@pipedog/cloudflare", [
      "WorkersAIAuraTTSService",
    ]),
    svc("deepgram_tts", "Deepgram", "@pipedog/deepgram", ["DeepgramTTSService"]),
    svc("deepgram_flux_tts", "Deepgram Flux", "@pipedog/deepgram", ["DeepgramFluxTTSService"]),
    svc("elevenlabs_tts", "ElevenLabs", "@pipedog/elevenlabs", ["ElevenLabsTTSService"]),
    svc("elevenlabs_dialogue_tts", "ElevenLabs Text to Dialogue", "@pipedog/elevenlabs", [
      "ElevenLabsDialogueTTSService",
    ]),
    svc("fish_tts", "Fish Audio", "@pipedog/fish", ["FishAudioTTSService"]),
    svc("gemini_tts", "Gemini TTS", "@pipedog/google", ["GeminiTTSService"]),
    svc("google_tts", "Google TTS", "@pipedog/google", ["GoogleTTSService"], {
      note: "Uses Google's gRPC Node SDK: runs on Bun and Node, not on Workers.",
    }),
    svc("gradium_tts", "Gradium", "@pipedog/gradium", ["GradiumTTSService"]),
    svc("groq_tts", "Groq TTS", "@pipedog/groq", ["GroqTTSService"]),
    svc("hume_tts", "Hume", "@pipedog/hume", ["HumeTTSService"]),
    svc("inworld_tts", "Inworld", "@pipedog/inworld", ["InworldTTSService"]),
    svc("kokoro_tts", "Kokoro", "@pipedog/kokoro", ["KokoroTTSService"], {
      extraDependencies: {
        "onnxruntime-node": "^1.30.0",
        "@echogarden/espeak-ng-emscripten": "^0.3.5",
      },
      note: "Runs the model locally (downloaded on first use into ~/.cache/pipedog): Bun, Node and Deno, not Workers.",
    }),
    svc("minimax_tts", "MiniMax", "@pipedog/minimax", ["MiniMaxHttpTTSService"]),
    svc("mistral_tts", "Mistral", "@pipedog/mistral", ["MistralTTSService"]),
    svc("neuphonic_tts", "Neuphonic", "@pipedog/neuphonic", ["NeuphonicTTSService"]),
    svc("openai_tts", "OpenAI TTS", "@pipedog/openai", ["OpenAITTSService"]),
    svc("piper_tts", "Piper", "@pipedog/piper", ["PiperTTSService"], {
      extraDependencies: {
        "onnxruntime-node": "^1.30.0",
        "@echogarden/espeak-ng-emscripten": "^0.3.5",
      },
      note: "Runs the model locally (downloaded on first use into ~/.cache/pipedog): Bun, Node and Deno, not Workers.",
    }),
    svc("pockettts_tts", "Pocket TTS", "@pipedog/pocket-tts", ["PocketTTSService"], {
      extraDependencies: { "onnxruntime-node": "^1.30.0" },
      note: "Runs the model locally (downloaded on first use into ~/.cache/pipedog): Bun, Node and Deno, not Workers.",
    }),
    svc("rime_tts", "Rime", "@pipedog/rime", ["RimeTTSService"]),
    svc("rime_v1_tts", "Rime (WebSocket v1)", "@pipedog/rime", ["RimeV1TTSService"]),
    svc("soniox_tts", "Soniox", "@pipedog/soniox", ["SonioxTTSService"]),
    svc("speechmatics_tts", "Speechmatics", "@pipedog/speechmatics", ["SpeechmaticsTTSService"]),
    svc("sarvam_tts", "Sarvam AI", "@pipedog/sarvam", ["SarvamTTSService"]),
    svc("smallest_tts", "Smallest AI", "@pipedog/smallest", ["SmallestTTSService"]),
    svc("resembleai_tts", "Resemble AI", "@pipedog/resembleai", ["ResembleAITTSService"]),
    svc("speechify_tts", "Speechify", "@pipedog/speechify", ["SpeechifyHttpTTSService"]),
    svc("together_tts", "Together AI", "@pipedog/together", ["TogetherTTSService"]),
    svc("xai_tts", "xAI", "@pipedog/xai", ["XAITTSService"]),
  ];

  /** Realtime (speech-to-speech) services. */
  static readonly REALTIME_SERVICES: ServiceDefinition[] = [
    svc("aws_nova_realtime", "AWS Nova Sonic", "@pipedog/aws", ["AWSNovaSonicLLMService"]),
    svc("azure_realtime", "Azure Realtime", "@pipedog/azure", ["AzureRealtimeLLMService"]),
    svc("azure_voice_live", "Azure Voice Live", "@pipedog/azure", ["AzureVoiceLiveLLMService"]),
    svc("gemini_live_realtime", "Gemini Live", "@pipedog/google", ["GeminiLiveLLMService"]),
    svc("gemini_vertex_live_realtime", "Gemini Vertex Live", "@pipedog/google", [
      "GeminiLiveVertexLLMService",
    ]),
    svc("xai_realtime", "Grok Realtime", "@pipedog/xai", ["GrokRealtimeLLMService"]),
    svc("inworld_realtime", "Inworld Realtime", "@pipedog/inworld", ["InworldRealtimeLLMService"]),
    svc("openai_realtime", "OpenAI Realtime", "@pipedog/openai", ["OpenAIRealtimeLLMService"]),
    svc("ultravox", "Ultravox", "@pipedog/ultravox", ["UltravoxRealtimeLLMService"]),
  ];

  /** Video avatar services (web bots). */
  static readonly VIDEO_SERVICES: ServiceDefinition[] = [
    svc("heygen_video", "HeyGen", "@pipedog/heygen", ["HeyGenVideoService"]),
  ];
}
