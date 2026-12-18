// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_vonage_video_connector.py

/**
 * Tests for the Vonage Video Connector transport.
 *
 * DIVERGENCE: upstream mocks the `vonage_video_connector` module in
 * `sys.modules`; here the SDK is provided through `setVonageVideoSdk()` with a
 * mock client. There are no threads in pipedog (the SDK's calls run inline), so
 * the thread-only checks (`_executor`, `_loop_thread_id`, the "block until
 * interrupted" SDK threads) are adapted: a blocking SDK call is a promise that
 * never settles. Upstream patches the module constants `VIDEO_CONNECTOR_TIMEOUT`
 * and `VIDEO_QUEUE_MAXSIZE`; the former goes through `setVideoConnectorTimeout()`,
 * the latter is a queue of that size put in place of the client's.
 *
 * The client and the transports are held as `any` so the tests can reach the
 * members upstream's tests reach (`_client`, `_connected`, `_onStreamReceivedCb`...).
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import {
  createTask,
  Future,
  gather,
  gatherSettled,
  monotonic,
  Queue,
  sleep,
  TimeoutError,
} from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  CancelFrame,
  ClientConnectedFrame,
  EndFrame,
  InputAudioRawFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputImageRawFrame,
  StartFrame,
  UserAudioRawFrame,
  UserImageRawFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";

import {
  Connection,
  Session,
  Stream,
  setVideoConnectorTimeout,
  setVonageVideoSdk,
  VonageClient,
  VonageClientListener,
} from "../src/client.ts";
import {
  AudioProps,
  checkAudioData,
  ImageFormat,
  imageColorspaceConversion,
  processAudio,
  processAudioChannels,
} from "../src/utils.ts";
import {
  AudioInFrameSource,
  SubscribeSettings,
  VonageException,
  VonageVideoConnectorInputTransport,
  VonageVideoConnectorOutputTransport,
  VonageVideoConnectorTransport,
  VonageVideoConnectorTransportParams,
} from "../src/video_connector.ts";

type Obj = Record<string, any>;

// Plain stand-ins for the SDK's models (upstream's frozen dataclasses).

const DUMMY_CONNECTION = new Connection({ id: "dummy", creationTime: new Date(-8.64e15) });

function mockSubscriber(stream: Stream): Obj {
  return { stream };
}

function mockPublisher(stream: Stream): Obj {
  return { stream };
}

function mockAudioData(
  sampleBuffer: Int16Array,
  numberOfFrames: number,
  numberOfChannels: number,
  sampleRate: number,
): Obj {
  return { sampleBuffer, numberOfFrames, numberOfChannels, sampleRate };
}

/** `memoryview(bytes)` cast to 16-bit samples. */
function int16FromBytes(bytes: number[]): Int16Array {
  return new Int16Array(Uint8Array.from(bytes).buffer);
}

/** `array.tobytes()` */
function toBytes(array: Int16Array | Uint8Array): Uint8Array {
  return new Uint8Array(array.buffer, array.byteOffset, array.byteLength).slice();
}

/** A flat `Uint8Array` from nested numbers (`np.array(..., dtype=np.uint8).tobytes()`). */
function u8(nested: unknown[]): Uint8Array {
  return Uint8Array.from((nested as any).flat(Infinity) as number[]);
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

/** An RGB image with constant channels. */
function solidRgb(width: number, height: number, r: number, g: number, b: number): Uint8Array {
  const image = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    image[3 * i] = r;
    image[3 * i + 1] = g;
    image[3 * i + 2] = b;
  }
  return image;
}

/** The error a promise rejects with (`pytest.raises(...) as exc_info`). */
async function raises(promise: PromiseLike<unknown>): Promise<any> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("DID NOT RAISE");
}

interface SubscriberCallbacks {
  onErrorCb: (subscriber: any, error: string, code: number) => void;
  onConnectedCb: (subscriber: any) => void;
  onDisconnectedCb: (subscriber: any) => void;
  onRenderFrameCb: (subscriber: any, frame: any) => void;
  onAudioDataCb?: (subscriber: any, audioData: any) => void;
}

interface ConnectCallbacks {
  onErrorCb: (session: any, description: string, code: number) => void;
  onDisconnectedCb: (session: any) => void;
  onReadyForAudioCb: (session: any) => void;
}

describe("TestVonageVideoConnectorTransport", () => {
  // Fixtures, rebuilt for every test (upstream's setup_method).
  let mockClientInstance: Obj;
  let sdkFactory: ReturnType<typeof mock>;
  let applicationId: string;
  let sessionId: string;
  let token: string;
  let frameProcessorSetupCache: FrameProcessorSetup | null;
  let connectCallbacks: ConnectCallbacks | null;
  let subscriberCallbacks: Record<string, SubscriberCallbacks>;
  let patches: { mockRestore(): void }[];

  beforeEach(() => {
    // Mock client instance
    mockClientInstance = {
      connect: mock((..._args: any[]): any => true),
      disconnect: mock((..._args: any[]): any => undefined),
      publish: mock((..._args: any[]): any => true),
      unpublish: mock((..._args: any[]): any => undefined),
      subscribe: mock((..._args: any[]): any => true),
      unsubscribe: mock((..._args: any[]): any => undefined),
      addAudio: mock((..._args: any[]): any => true),
      addVideo: mock((..._args: any[]): any => true),
      clearMediaBuffers: mock((..._args: any[]): any => undefined),
    };
    sdkFactory = mock(() => mockClientInstance as any);
    setVonageVideoSdk(sdkFactory as any);

    // Common test data
    applicationId = "test-app-id";
    sessionId = "test-session-id";
    token = "test-token";
    frameProcessorSetupCache = null;

    // subscriber state
    connectCallbacks = null;
    subscriberCallbacks = {};
    patches = [];
  });

  afterEach(() => {
    for (const patch of patches) {
      patch.mockRestore();
    }
    setVideoConnectorTimeout(null);
    setVonageVideoSdk(null);
  });

  /** `patch.object(obj, name, impl)`: replaced for the rest of the test. */
  function patchObject(obj: object, name: string, impl: (...args: any[]) => any = () => undefined) {
    const spy = spyOn(obj as any, name).mockImplementation(impl as any);
    patches.push(spy);
    return spy;
  }

  function getFrameProcessorSetup(options: Obj = {}): FrameProcessorSetup {
    const hasOptions = Object.keys(options).length > 0;
    if (!hasOptions && frameProcessorSetupCache !== null) {
      return frameProcessorSetupCache;
    }

    const clock = new SystemClock();
    const taskManager = new TaskManager();
    const setup = new FrameProcessorSetup({
      clock,
      taskManager,
      pipelineWorker: { appResources: null, workerRunner: null } as any,
      ...options,
    });
    if (!hasOptions) {
      frameProcessorSetupCache = setup;
    }
    return setup;
  }

  /**
   * Wait for a condition to become true with timeout.
   *
   * @param condition Returns true when the condition is met.
   * @param timeout Maximum time to wait, in seconds.
   * @param checkInterval How often to check the condition, in seconds.
   * @throws TimeoutError If the condition is not met within the timeout.
   */
  async function waitForCondition(
    condition: () => boolean,
    timeout = 1,
    checkInterval = 0.01,
  ): Promise<void> {
    const startTime = monotonic();

    while (!condition()) {
      if (monotonic() - startTime > timeout) {
        throw new TimeoutError(`Condition not met within ${timeout}s`);
      }
      await sleep(checkInterval);
    }
  }

  function calls(m: Obj): any[][] {
    return m.mock.calls;
  }

  test("test_vonage_client_listener_defaults", () => {
    // Test VonageClientListener default values.
    const listener = new VonageClientListener();
    expect(listener.onConnected).not.toBeNull();
    expect(listener.onDisconnected).not.toBeNull();
    expect(listener.onError).not.toBeNull();
    expect(listener.onAudioIn).not.toBeNull();
    expect(listener.onStreamReceived).not.toBeNull();
    expect(listener.onStreamDropped).not.toBeNull();
    expect(listener.onSubscriberConnected).not.toBeNull();
    expect(listener.onSubscriberDisconnected).not.toBeNull();
  });

  test("test_vonage_transport_params_defaults", () => {
    // Test VonageVideoConnectorTransportParams default values.
    const params = new VonageVideoConnectorTransportParams();
    expect(params.publisherName).toBe("Bot");
    expect(params.publisherEnableOpusDtx).toBe(false);
    expect(params.publisherEnableCaptions).toBe(false);
    expect(params.sessionEnableMigration).toBe(false);
  });

  test("test_vonage_client_initialization", () => {
    // Test VonageClient initialization.
    // Reset the mock for this specific test
    sdkFactory.mockClear();

    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client: any = new VonageClient(applicationId, sessionId, token, params);

    expect(client._applicationId).toBe(applicationId);
    expect(client._sessionId).toBe(sessionId);
    expect(client._token).toBe(token);
    expect(client._params).toEqual(params);
    expect(client._connected).toBe(false);
    expect(client._connectionCounter).toBe(0);
    expect(sdkFactory).toHaveBeenCalledTimes(1);

    // check getting the event loop before setup raises error
    expect(() => client._getEventLoop()).toThrow("missing task manager");

    // check pushing events before setup raises error
    const mockCoro = async (): Promise<void> => {};
    expect(() => client._sdkEventCbToLoop(mockCoro)).toThrow("missing event queue");
  });

  test("test_vonage_client_add_remove_listener", () => {
    // Test adding and removing listeners from VonageClient.
    const params = new VonageVideoConnectorTransportParams();
    const client: any = new VonageClient(applicationId, sessionId, token, params);

    const listener = new VonageClientListener();
    const listenerId = client.addListener(listener);

    expect(typeof listenerId).toBe("number");
    expect(client._listeners.has(listenerId)).toBe(true);
    expect(client._listeners.get(listenerId)).toBe(listener);

    client.removeListener(listenerId);
    expect(client._listeners.has(listenerId)).toBe(false);
  });

  /** Helper to set up the audio ready callback. */
  function setupAudioReadyCallback(_client: any, callReadyForAudio: boolean): void {
    const connectSideEffect = (options: Obj): boolean => {
      if (callReadyForAudio) {
        options.onReadyForAudioCb(new Session({ id: "session" }));
      }

      connectCallbacks = {
        onErrorCb: options.onErrorCb,
        onDisconnectedCb: options.onDisconnectedCb,
        onReadyForAudioCb: options.onReadyForAudioCb,
      };
      return true;
    };

    mockClientInstance.connect = mock(connectSideEffect);
  }

  function setupSubscriberCallbacks(_client: any): void {
    const subscribeSideEffect = (stream: Stream, options: Obj): boolean => {
      subscriberCallbacks[stream.id] = {
        onErrorCb: options.onErrorCb,
        onConnectedCb: options.onConnectedCb,
        onDisconnectedCb: options.onDisconnectedCb,
        onRenderFrameCb: options.onRenderFrameCb,
        onAudioDataCb: options.onAudioDataCb,
      };
      return true;
    };

    mockClientInstance.subscribe = mock(subscribeSideEffect);
  }

  async function subscribeNHandleCallbacks(
    client: any,
    streamId: string,
    params: SubscribeSettings,
    callback: (callbacks: SubscriberCallbacks) => void,
  ): Promise<void> {
    const task = createTask(() => client.subscribeToStream(streamId, params));
    await waitForCondition(() => streamId in subscriberCallbacks, 2);
    callback(subscriberCallbacks[streamId] as SubscriberCallbacks);
    await task;
  }

  async function createClient(
    params: VonageVideoConnectorTransportParams | null = null,
    setupConnectMock = true,
  ): Promise<any> {
    params = params ?? new VonageVideoConnectorTransportParams();
    const client: any = new VonageClient(applicationId, sessionId, token, params);
    if (setupConnectMock) {
      setupAudioReadyCallback(client, true);
    }

    setupSubscriberCallbacks(client);

    await client.setup(getFrameProcessorSetup());

    return client;
  }

  /** Helper to run a callback "in a separate thread" (there are no threads here). */
  async function runInThread<T>(callback: () => T): Promise<T> {
    await sleep(0);
    return callback();
  }

  /** Helper to wait for all async tasks in the client to complete. */
  async function waitClientAsyncTasks(client: any): Promise<void> {
    // Wait for all queues to be joined (all tasks processed)
    if (client._eventQueue) {
      await client._eventQueue.join();
    }
    if (client._audioQueue) {
      await client._audioQueue.join();
    }
    if (client._videoQueue) {
      await client._videoQueue.join();
    }
  }

  async function createOutputTransport(
    params: VonageVideoConnectorTransportParams,
    setupOptions: Obj = {},
  ): Promise<any> {
    const client = new VonageClient(applicationId, sessionId, token, params);
    const transport: any = new VonageVideoConnectorOutputTransport(client, params);
    // Transports connect during setup(), so keep the SDK out of it.
    patchObject(client, "_sdkConnect", async () => {});
    await transport.setup(getFrameProcessorSetup(setupOptions));

    return transport;
  }

  async function createInputTransport(
    params: VonageVideoConnectorTransportParams,
    setupOptions: Obj = {},
  ): Promise<any> {
    const client = new VonageClient(applicationId, sessionId, token, params);
    const transport: any = new VonageVideoConnectorInputTransport(client, params);
    // Transports connect during setup(), so keep the SDK out of it.
    patchObject(client, "_sdkConnect", async () => {});
    await transport.setup(getFrameProcessorSetup(setupOptions));

    return transport;
  }

  async function createTransport(params: VonageVideoConnectorTransportParams): Promise<any> {
    const transport: any = new VonageVideoConnectorTransport(
      applicationId,
      sessionId,
      token,
      params,
    );
    // Transports connect during setup(), so keep the SDK out of it.
    patchObject(transport.input()._client, "_sdkConnect", async () => {});
    await transport.input().setup(getFrameProcessorSetup());
    await transport.output().setup(getFrameProcessorSetup());

    return transport;
  }

  // DIVERGENCE: the SDK's blocking calls run on a one-worker thread pool upstream, and the
  // client holds that thread until its last holder cleans up. There is no thread here.
  test.skip("test_vonage_client_thread_outlives_the_first_holder", async () => {
    // The input and output transports both set this client up and both clean
    // it up, and the last of them is the one that actually disconnects, on this
    // thread. Releasing it with the first would leave the SDK connection live.
  });

  test("test_vonage_client_setup_n_cleanup", async () => {
    // Test VonageClient setup and cleanup methods.
    const params = new VonageVideoConnectorTransportParams();
    const client: any = new VonageClient(applicationId, sessionId, token, params);

    // Before setup, task manager and queues should be None
    expect(client._taskManager).toBeNull();
    expect(client._eventQueue).toBeNull();
    expect(client._eventTask).toBeNull();
    expect(client._audioQueue).toBeNull();
    expect(client._audioTask).toBeNull();
    expect(client._videoQueue).toBeNull();
    expect(client._videoTask).toBeNull();

    // Setup the client
    const setup = getFrameProcessorSetup();
    await client.setup(setup);

    // Mock connection
    mockClientInstance.connect.mockImplementation(() => true);
    client._connected = true;
    client._connectionCounter = 1;

    // After setup, task manager and queues should be initialized
    expect(client._taskManager).not.toBeNull();
    expect(client._taskManager).toBe(setup.taskManager);
    expect(client._eventQueue).not.toBeNull();
    expect(client._eventTask).not.toBeNull();
    expect(client._audioQueue).not.toBeNull();
    expect(client._audioTask).not.toBeNull();
    expect(client._videoQueue).not.toBeNull();
    expect(client._videoTask).not.toBeNull();

    // Test that calling setup again doesn't recreate the task manager
    const oldTaskManager = client._taskManager;
    const oldEventQueue = client._eventQueue;
    const oldEventTask = client._eventTask;
    await client.setup(setup);
    expect(client._taskManager).toBe(oldTaskManager);
    expect(client._eventQueue).toBe(oldEventQueue);
    expect(client._eventTask).toBe(oldEventTask);

    // Test cleanup without being connected
    await client.cleanup();

    // After cleanup, tasks should be cancelled
    expect(client._eventTask).toBeNull();
    expect(client._audioTask).toBeNull();
    expect(client._videoTask).toBeNull();

    // Verify disconnect was called
    expect(mockClientInstance.disconnect).toHaveBeenCalled();
  });

  const audioVideoCombos: [boolean, boolean][] = [
    [true, false],
    [false, true],
    [true, true],
    [false, false],
  ];

  for (const [hasAudio, hasVideo] of audioVideoCombos) {
    test(`test_vonage_client_connect_first_time[${hasAudio}-${hasVideo}]`, async () => {
      // Test VonageClient connect method for first connection.
      const params: any = new VonageVideoConnectorTransportParams();

      // make changes to params depending on the configuration to check the right value
      // goes to the right destination
      params.audioInChannels = hasVideo ? 1 : 2;
      params.audioOutChannels = hasVideo ? 2 : 1;
      params.audioInSampleRate = hasVideo ? 44100 : 22050;
      params.audioOutSampleRate = hasVideo ? 22050 : 44100;
      params.sessionEnableMigration = hasVideo;
      params.videoOutColorFormat = hasAudio ? "YCbCr" : "RGB";
      params.videoOutFramerate = hasAudio ? 30 : 15;
      params.videoOutWidth = hasAudio ? 1280 : 640;
      params.videoOutHeight = hasAudio ? 720 : 480;
      params.audioInEnabled = hasAudio;
      params.audioOutEnabled = hasAudio;
      params.videoInEnabled = hasVideo;
      params.videoOutEnabled = hasVideo;
      params.videoConnectorLogLevel = hasAudio ? "WARN" : "ERROR";

      const client = await createClient(params);

      // Mock the connect method to return True
      mockClientInstance.connect.mockImplementation(() => true);

      const listener = new VonageClientListener();
      listener.onConnected = mock(async () => {});
      // only set this callback if we have audio enabled
      setupAudioReadyCallback(client, hasAudio);
      const listenerId = client.addListener(listener);
      await client.connect();

      expect(typeof listenerId).toBe("number");
      expect(mockClientInstance.connect).toHaveBeenCalledTimes(1);

      // Verify connect was called with correct parameters
      const callArgs = calls(mockClientInstance.connect)[0]?.[0] as Obj;
      expect(callArgs.applicationId).toBe(applicationId);
      expect(callArgs.sessionId).toBe(sessionId);
      expect(callArgs.token).toBe(token);
      expect(callArgs.sessionSettings).toEqual({
        av: {
          audioPublisher: {
            sampleRate: params.audioOutSampleRate,
            numberOfChannels: params.audioOutChannels,
          },
          audioSubscribersMix: {
            sampleRate: params.audioInSampleRate,
            numberOfChannels: params.audioInChannels,
          },
          videoPublisher: {
            resolution: { width: params.videoOutWidth, height: params.videoOutHeight },
            fps: params.videoOutFramerate,
            format: client._videoOutColorFormatVonage,
          },
        },
        enableMigration: params.sessionEnableMigration,
        logging: { level: params.videoConnectorLogLevel },
      });
      expect(connectCallbacks).not.toBeNull();
      const cbs = connectCallbacks as unknown as ConnectCallbacks;
      // the session mixed audio callback is only registered when mixed audio is wanted
      // (audio enabled and, by default, mixed mode); otherwise it's left out
      if (hasAudio) {
        expect(callArgs.onAudioDataCb).toBe(client._onSessionAudioDataCb);
      } else {
        expect("onAudioDataCb" in callArgs).toBe(false);
      }
      expect(callArgs.onErrorCb).toBe(cbs.onErrorCb);
      expect(callArgs.onConnectedCb).toBe(client._onSessionConnectedCb);
      expect(callArgs.onDisconnectedCb).toBe(cbs.onDisconnectedCb);
      expect(callArgs.onReadyForAudioCb).toBe(cbs.onReadyForAudioCb);
      expect(callArgs.onStreamReceivedCb).toBe(client._onStreamReceivedCb);
      expect(callArgs.onStreamDroppedCb).toBe(client._onStreamDroppedCb);

      expect(listener.onConnected).toHaveBeenCalledTimes(1);
    });
  }

  for (const [hasAudio, hasVideo] of audioVideoCombos) {
    test(`test_vonage_client_publish_after_connect[${hasAudio}-${hasVideo}]`, async () => {
      // Test VonageClient publishes after being connected method for first connection.
      const params: any = new VonageVideoConnectorTransportParams();

      // make changes to params depending on the configuration to check the right value
      // goes to the right destination
      params.audioInEnabled = hasAudio;
      params.audioOutEnabled = hasAudio;
      params.videoInEnabled = hasVideo;
      params.videoOutEnabled = hasVideo;
      params.audioOutChannels = hasVideo ? 2 : 1;
      params.publisherEnableOpusDtx = !hasVideo;
      params.publisherEnableCaptions = hasAudio;
      params.publisherName = hasAudio ? "test-audio" : "test-video";

      const client = await createClient(params);
      await client.connect();

      expect(mockClientInstance.connect).toHaveBeenCalledTimes(1);

      // trigger the _onSessionConnectedCb to simulate being connected
      await runInThread(() => client._onSessionConnectedCb(new Session({ id: "session" })));
      await waitClientAsyncTasks(client);

      // if no audio and no video, publish should not be called
      if (!hasAudio && !hasVideo) {
        expect(mockClientInstance.publish).not.toHaveBeenCalled();
        return;
      }

      // Verify publish was called with correct parameters
      expect(mockClientInstance.publish).toHaveBeenCalledTimes(1);
      const callArgs = calls(mockClientInstance.publish)[0]?.[0] as Obj;
      expect(callArgs.settings).toEqual({
        name: params.publisherName,
        audioSettings: {
          enableStereoMode: params.audioOutChannels === 2,
          enableOpusDtx: params.publisherEnableOpusDtx,
        },
        hasAudio,
        hasVideo,
        enableCaptions: params.publisherEnableCaptions,
      });
      expect(callArgs.onErrorCb).toBe(client._onPublisherErrorCb);
      expect(callArgs.onStreamCreatedCb).toBe(client._onPublisherStreamCreatedCb);
      expect(callArgs.onStreamDestroyedCb).toBe(client._onPublisherStreamDestroyedCb);
    });
  }

  test("test_vonage_client_connect_already_connected", async () => {
    // Test VonageClient connect when already connected.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params);

    // add some listeners, tests multiple listeners are notified, test no notifiaction after removal too
    const listener1 = new VonageClientListener();
    listener1.onConnected = mock(async () => {});
    client.addListener(listener1);
    const listener2 = new VonageClientListener();
    listener2.onConnected = mock(async () => {});
    client.addListener(listener2);
    const listener3 = new VonageClientListener();
    listener3.onConnected = mock(async () => {});
    const listenerId3 = client.addListener(listener3);
    client.removeListener(listenerId3);

    // First connection, connection is performed
    await client.connect();
    expect(mockClientInstance.connect).toHaveBeenCalledTimes(1);
    expect(listener1.onConnected).toHaveBeenCalledTimes(1);
    expect(listener2.onConnected).toHaveBeenCalledTimes(1);

    // Second connection, should not trigger a new connect call or raised any events
    await client.connect();
    expect(mockClientInstance.connect).toHaveBeenCalledTimes(1);
    expect(listener1.onConnected).toHaveBeenCalledTimes(1);
    expect(listener2.onConnected).toHaveBeenCalledTimes(1);

    // the removed listener should not have received any events
    expect(listener3.onConnected).not.toHaveBeenCalled();
  });

  test("test_vonage_client_connect_while_disconnecting", async () => {
    // Test VonageClient waits for disconnect to complete before connecting.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params);

    mockClientInstance.disconnect = mock(() => undefined);

    // Simulate disconnect in progress
    const disconnectFuture = new Future<void>();
    client._disconnectingFuture = disconnectFuture;

    // Start connect task - it should block waiting for disconnect
    const connectTask = createTask(() => client.connect());

    // Give control to the event loop to let connect task start
    await sleep(0.2);

    expect(mockClientInstance.connect).not.toHaveBeenCalled();

    // Resolve the disconnect future to unblock connect
    disconnectFuture.setResult(undefined);

    // Wait for connect to complete
    await connectTask;

    expect(mockClientInstance.connect).toHaveBeenCalledTimes(1);

    // Verify client state
    expect(client._connected).toBe(true);
    expect(client._connectionCounter).toBe(1);
  });

  test("test_vonage_client_timeout_while_connecting", async () => {
    // Test VonageClient handles timeout during connection.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params, false);

    // Mock the SDK connect method to block forever (upstream: a thread blocked until interrupted)
    mockClientInstance.connect.mockImplementation(() => new Promise<boolean>(() => {}));

    // Patch the timeout to be very short for fast test execution
    setVideoConnectorTimeout(0.1);
    // Attempt to connect, should timeout
    expect(await raises(client.connect())).toBeInstanceOf(TimeoutError);

    // Verify client state after timeout
    expect(client._connected).toBe(false);
    expect(client._connectionCounter).toBe(0);
    expect(client._connectingFuture).toBeNull();
  });

  test("test_vonage_client_concurrent_connects", async () => {
    // Test VonageClient concurrent connects.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params);

    // Mock the connect method to return True and store the callback
    const connectingFuture = new Future<(session: any) => void>();

    const connectSideEffect = (options: Obj): boolean => {
      expect(options.onReadyForAudioCb).not.toBeNull();
      connectingFuture.setResult(options.onReadyForAudioCb);
      return true;
    };

    mockClientInstance.connect = mock(connectSideEffect);

    // create a listener
    const listener = new VonageClientListener();
    listener.onConnected = mock(async () => {});
    client.addListener(listener);

    // send two parallel connect calls and let them get stuck awaiting
    const connect1Task = createTask(() => client.connect());
    const connect2Task = createTask(() => client.connect());

    const audioReadyCb = await connectingFuture;

    // Now both connects are waiting on the same promise, we can set it to complete
    audioReadyCb(new Session({ id: "session" }));

    // await for the connections to now complete
    await gather(connect1Task, connect2Task);

    // SDK connect should only be called once
    expect(mockClientInstance.connect).toHaveBeenCalledTimes(1);
    expect(listener.onConnected).toHaveBeenCalledTimes(1);
  });

  test("test_vonage_client_connect_failure", async () => {
    // Test VonageClient connect method when connection fails.
    const client = await createClient(null, false);

    // Mock the connect method to return False
    mockClientInstance.connect.mockImplementation(() => false);

    const err = await raises(client.connect());

    expect(String(err.message)).toContain("Could not connect to session");
  });

  test("test_vonage_client_concurrent_connects_failure", async () => {
    // Test VonageClient concurrent connects all get the connection error.
    const params = new VonageVideoConnectorTransportParams({ audioOutEnabled: true });
    const client = await createClient(params, false);
    setupAudioReadyCallback(client, false);

    const connect1Task = createTask(() => client.connect());
    const connect2Task = createTask(() => client.connect());
    await waitForCondition(() => connectCallbacks !== null);
    expect(connectCallbacks).not.toBeNull();

    const session = new Session({ id: "session" });
    (connectCallbacks as unknown as ConnectCallbacks).onErrorCb(session, "Invalid token", 1004);

    const results = await gatherSettled(connect1Task, connect2Task);

    expect(mockClientInstance.connect).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result).toBeInstanceOf(VonageException);
      expect(String((result as Error).message)).toContain("Invalid token");
    }
  });

  test("test_vonage_client_disconnect_before_connecting", async () => {
    // Test VonageClient disconnect method before connecting.
    const client = await createClient();

    const listener = new VonageClientListener();
    listener.onDisconnected = mock(async () => {});
    client.addListener(listener);

    await client.disconnect();

    expect(mockClientInstance.disconnect).not.toHaveBeenCalled();
    expect(listener.onDisconnected).not.toHaveBeenCalled();
  });

  test("test_vonage_client_disconnect", async () => {
    // Test VonageClient disconnect method.
    const client = await createClient();

    // create a listener
    const listener = new VonageClientListener();
    listener.onDisconnected = mock(async () => {});
    client.addListener(listener);

    // send two parallel connect calls and let them get stuck awaiting
    // await for the connections to now complete
    await gather(
      () => client.connect(),
      () => client.connect(),
    );

    // Add some items to the queues before disconnect
    expect(client._eventQueue).not.toBeNull();
    expect(client._audioQueue).not.toBeNull();
    expect(client._videoQueue).not.toBeNull();

    const mockEventTask = async (): Promise<void> => {};
    const mockAudioTask = async (): Promise<void> => {};
    const mockVideoTask = async (): Promise<void> => {};

    await client._eventQueue.put(mockEventTask);
    await client._audioQueue.put(mockAudioTask);
    await client._videoQueue.put(mockVideoTask);

    // Verify queues have items
    expect(client._eventQueue.qsize()).toBe(1);
    expect(client._audioQueue.qsize()).toBe(1);
    expect(client._videoQueue.qsize()).toBe(1);

    // Mock the client's clear_media_buffers method
    mockClientInstance.clearMediaBuffers = mock(() => undefined);

    // send the first disconnect call, we should still be connected
    await client.disconnect();
    expect(mockClientInstance.disconnect).not.toHaveBeenCalled();
    expect(mockClientInstance.clearMediaBuffers).not.toHaveBeenCalled();
    expect(listener.onDisconnected).not.toHaveBeenCalled();

    // Queues should still have items since we didn't actually disconnect
    expect(client._eventQueue.qsize()).toBe(1);
    expect(client._audioQueue.qsize()).toBe(1);
    expect(client._videoQueue.qsize()).toBe(1);

    // check the second disconnect now disconnects for real
    await client.disconnect();
    expect(mockClientInstance.disconnect).toHaveBeenCalledTimes(1);
    expect(mockClientInstance.clearMediaBuffers).toHaveBeenCalledTimes(1);
    expect(listener.onDisconnected).toHaveBeenCalledTimes(1);

    // Verify queues are now empty after disconnect
    expect(client._eventQueue.qsize()).toBe(0);
    expect(client._audioQueue.qsize()).toBe(0);
    expect(client._videoQueue.qsize()).toBe(0);

    // an extra disconnect should not do anything
    await client.disconnect();
    expect(mockClientInstance.disconnect).toHaveBeenCalledTimes(1);
    expect(mockClientInstance.clearMediaBuffers).toHaveBeenCalledTimes(1);
    expect(listener.onDisconnected).toHaveBeenCalledTimes(1);
  });

  test("test_vonage_client_disconnect_while_connecting", async () => {
    // Test VonageClient waits for connect to complete before disconnecting.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params);

    client._connected = true;
    client._connectionCounter = 1;
    mockClientInstance.connect = mock(() => undefined);

    // Simulate connect in progress
    const connectFuture = new Future<void>();
    client._connectingFuture = connectFuture;

    // Start disconnect task - it should block waiting for disconnect
    const disconnectTask = createTask(() => client.disconnect());

    // Give control to the event loop to let disconnect task start
    await sleep(0.2);

    expect(mockClientInstance.disconnect).not.toHaveBeenCalled();

    // Resolve the disconnect future to unblock connect
    connectFuture.setResult(undefined);

    // Wait for connect to complete
    await disconnectTask;

    expect(mockClientInstance.disconnect).toHaveBeenCalledTimes(1);

    // Verify client state
    expect(client._connected).toBe(false);
    expect(client._connectionCounter).toBe(0);
  });

  test("test_vonage_client_timeout_while_disconnecting", async () => {
    // Test VonageClient handles timeout during disconnection.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params, false);

    await client.connect();
    expect(client._connectionCounter).toBe(1);

    // Mock the SDK disconnect method to block forever (upstream: a thread blocked until interrupted)
    mockClientInstance.disconnect.mockImplementation(() => new Promise<void>(() => {}));

    // Patch the timeout to be very short for fast test execution
    setVideoConnectorTimeout(0.1);
    // Attempt to disconnect, should timeout
    expect(await raises(client.disconnect())).toBeInstanceOf(TimeoutError);

    // Verify client state after timeout
    expect(client._connected).toBe(true);
    expect(client._connectionCounter).toBe(1);
    expect(client._disconnectingFuture).toBeNull();
  });

  test("test_vonage_client_clear_media_buffers", async () => {
    // Test VonageClient clear_media_buffers method.
    const params = new VonageVideoConnectorTransportParams({
      audioOutChannels: 2,
      audioOutSampleRate: 48000,
    });
    const client = await createClient(params);

    // Add some items to the audio and video queues
    expect(client._audioQueue).not.toBeNull();
    expect(client._videoQueue).not.toBeNull();

    // Create mock coroutines to add to queues
    const mockAudioTask = async (): Promise<void> => {};
    const mockVideoTask = async (): Promise<void> => {};

    // Put some items in the queues
    await client._audioQueue.put(mockAudioTask);
    await client._audioQueue.put(mockAudioTask);
    await client._videoQueue.put(mockVideoTask);

    // Verify queues have items
    expect(client._audioQueue.qsize()).toBe(2);
    expect(client._videoQueue.qsize()).toBe(1);

    // Mock the client's clear_media_buffers method
    mockClientInstance.clearMediaBuffers = mock(() => undefined);

    // Clear the buffers
    client.clearMediaBuffers();

    // Verify queues are now empty
    expect(client._audioQueue.qsize()).toBe(0);
    expect(client._videoQueue.qsize()).toBe(0);

    // Verify the SDK client's clear_media_buffers was called
    expect(mockClientInstance.clearMediaBuffers).toHaveBeenCalledTimes(1);
  });

  test("test_vonage_client_sdk_cb_to_loop_full_queue", async () => {
    // Test VonageClient SDK callback to loop filling up the queue.
    const params = new VonageVideoConnectorTransportParams();
    const client = await createClient(params);

    // Upstream patches VIDEO_QUEUE_MAXSIZE to 1 before the client is created; here a queue of
    // that size, with no consumer, stands in for the client's video queue.
    client._videoQueue = new Queue(1);
    // (There is no loop thread to check: `_loop_thread_id` has no equivalent.)
    expect(client._videoQueue).not.toBeNull();

    // Create a mock coroutine to queue
    const mockTask = async (): Promise<void> => {};

    // Fill queue to max size
    for (let i = 0; i < client._videoQueue.maxsize; i++) {
      await client._videoQueue.put(mockTask);
    }

    // Queue should be full
    expect(client._videoQueue.qsize()).toBe(client._videoQueue.maxsize);
    // This should log an error and drop the event
    const asyncTask = mock(async () => {});
    client._sdkCbToLoop("test_event", client._videoQueue, asyncTask);

    // Queue should still be full (no new item added)
    expect(client._videoQueue.qsize()).toBe(client._videoQueue.maxsize);
    // check the callback was dropped: what is queued is the original task, never the new one
    const task = await client._videoQueue.get();
    expect(task).toBe(mockTask);
    expect(asyncTask).not.toHaveBeenCalled();
    client._videoQueue.taskDone();
  });

  test("test_vonage_client_get_audio_with_resampling", async () => {
    // Test VonageClient get_audio method.
    // Return resampled stereo data
    const resampledData = Uint8Array.from([7, 6, 5, 4, 3, 2, 1, 0]);
    const mockResamplerInstance = { resample: mock(async (..._args: any[]) => resampledData) };

    const params = new VonageVideoConnectorTransportParams({
      audioInChannels: 1,
      audioInSampleRate: 48000,
      audioInEnabled: true,
    });
    const client = await createClient(params);
    // upstream patches `create_stream_resampler` before the client is created
    client._resampler = mockResamplerInstance;
    const listener = new VonageClientListener();
    const onAudioInMock = mock(async (..._args: any[]) => {});
    listener.onAudioIn = onAudioInMock;
    client.addListener(listener);

    await client.connect();

    const mockAudioDataValue = mockAudioData(int16FromBytes([0, 1, 2, 3, 4, 5, 6, 7]), 4, 1, 16000);

    const session = new Session({ id: "test_session" });
    client._onSessionAudioDataCb(session, mockAudioDataValue);
    await waitForCondition(() => onAudioInMock.mock.calls.length > 0);

    expect(listener.onAudioIn).toHaveBeenCalledTimes(1);
    expect(listener.onAudioIn).toHaveBeenCalledWith(session, expect.anything());
    const frame = calls(onAudioInMock)[0]?.[1];
    expect(frame.audio).toEqual(resampledData);
    expect(frame.numFrames).toBe(4);
    expect(frame.sampleRate).toBe(48000);
    expect(frame.numChannels).toBe(1);
  });

  test("test_vonage_client_get_video", async () => {
    // Test VonageClient get video.
  });

  test("test_vonage_client_write_audio", async () => {
    // Test VonageClient write_audio method.
    const params = new VonageVideoConnectorTransportParams({
      audioOutChannels: 2,
      audioOutSampleRate: 48000,
    });
    const client = await createClient(params);

    // Create mock audio data
    const audioData = new OutputAudioRawFrame({
      audio: Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]),
      sampleRate: 48000,
      numChannels: 2,
    }); // 4 frames of 2-channel 16-bit audio

    await client.writeAudio(audioData);

    expect(mockClientInstance.addAudio).toHaveBeenCalledTimes(1);
    const callArgs = calls(mockClientInstance.addAudio)[0]?.[0];
    expect(toBytes(callArgs.sampleBuffer)).toEqual(audioData.audio);
    expect(callArgs.numberOfFrames).toBe(2); // 8 bytes / (2 channels * 2 bytes)
    expect(callArgs.numberOfChannels).toBe(2);
    expect(callArgs.sampleRate).toBe(48000);
  });

  test("test_vonage_client_write_audio_with_resampling", async () => {
    // Test VonageClient write_audio method.
    // Return resampled stereo data
    const resampledData = Uint8Array.from([7, 6, 5, 4, 3, 2, 1, 0]);
    const mockResamplerInstance = { resample: mock(async (..._args: any[]) => resampledData) };

    const params = new VonageVideoConnectorTransportParams({
      audioOutChannels: 1,
      audioOutSampleRate: 16000,
    });
    const client = await createClient(params);
    // upstream patches `create_stream_resampler` before the client is created
    client._resampler = mockResamplerInstance;

    // Create mock audio data
    const audioData = new OutputAudioRawFrame({
      audio: Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]),
      sampleRate: 48000,
      numChannels: 1,
    }); // 4 frames of 1-channel 16-bit audio

    await client.writeAudio(audioData);

    expect(mockClientInstance.addAudio).toHaveBeenCalledTimes(1);
    const callArgs = calls(mockClientInstance.addAudio)[0]?.[0];
    expect(toBytes(callArgs.sampleBuffer)).toEqual(resampledData);
    expect(callArgs.numberOfFrames).toBe(4); // 8 bytes / (1 channel * 2 bytes)
    expect(callArgs.numberOfChannels).toBe(1);
    expect(callArgs.sampleRate).toBe(16000);
  });

  test("test_vonage_client_write_video", async () => {
    // Test VonageClient write_video method.
    const params = new VonageVideoConnectorTransportParams({
      videoOutWidth: 640,
      videoOutHeight: 480,
      videoOutColorFormat: "RGB",
    });
    const client = await createClient(params);

    // Create a test RGB image (640x480, 3 channels)
    const [width, height] = [640, 480];
    // Create RGB data: simple gradient pattern
    const rgbBytes = solidRgb(width, height, 100, 150, 200);

    // Create OutputImageRawFrame
    const frame = new OutputImageRawFrame({
      image: rgbBytes,
      size: [width, height],
      format: "RGB",
    });

    // Mock the add_video method
    mockClientInstance.addVideo = mock(() => true);

    const result = await client.writeVideo(frame);

    // Verify add_video was called
    expect(result).toBe(true);
    expect(mockClientInstance.addVideo).toHaveBeenCalledTimes(1);

    // Get the VideoFrame argument
    const callArgs = calls(mockClientInstance.addVideo)[0]?.[0];

    // Verify the resolution
    expect(callArgs.resolution.width).toBe(width);
    expect(callArgs.resolution.height).toBe(height);

    // Verify the format
    expect(callArgs.format).toBe("RGB24");

    // Verify BGR conversion happened correctly
    const bgrImage = new Uint8Array(callArgs.frameBuffer);

    // Check that RGB was converted to BGR (channels swapped)
    expect(bgrImage[0]).toBe(200); // B channel (was R=200 in RGB)
    expect(bgrImage[1]).toBe(150); // G channel (unchanged)
    expect(bgrImage[2]).toBe(100); // R channel (was B=100 in RGB)
  });

  const subscribeCombos: [boolean, boolean][] = [
    [true, false],
    [false, true],
    [true, true],
  ];

  for (const [hasAudio, hasVideo] of subscribeCombos) {
    test(`test_vonage_client_subscribe_to_stream[${hasAudio}-${hasVideo}]`, async () => {
      // Test VonageClient subscribe_to_stream with a stream that exists in session.
      const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
      const client = await createClient(params);

      const listener = new VonageClientListener();
      client.addListener(listener);
      const onSubscriberConnectedMock = mock(async (..._args: any[]) => {});
      listener.onSubscriberConnected = onSubscriberConnectedMock;
      const onSubscriberDisconnectedMock = mock(async (..._args: any[]) => {});
      listener.onSubscriberDisconnected = onSubscriberDisconnectedMock;

      await client.connect();

      // Add a stream to the session
      const stream = new Stream({ id: "test_stream", connection: DUMMY_CONNECTION });
      client._sessionStreams.set("test_stream", stream);

      // Setup subscriber callbacks
      setupSubscriberCallbacks(client);

      // Subscribe with audio and video
      const subscribeParams = new SubscribeSettings({
        subscribeToAudio: hasAudio,
        subscribeToVideo: hasVideo,
        preferredResolution: hasVideo ? [640, 480] : null,
        preferredFramerate: hasVideo ? 30 : null,
      });

      const subscriber = mockSubscriber(stream);
      await subscribeNHandleCallbacks(client, "test_stream", subscribeParams, (callbacks) =>
        callbacks.onConnectedCb(subscriber),
      );
      await waitForCondition(() => onSubscriberConnectedMock.mock.calls.length > 0);
      expect(onSubscriberConnectedMock).toHaveBeenCalledTimes(1);
      expect(onSubscriberConnectedMock).toHaveBeenCalledWith(subscriber);

      // Verify subscribe was called with correct parameters
      expect(mockClientInstance.subscribe).toHaveBeenCalledTimes(1);
      const callArgs = calls(mockClientInstance.subscribe)[0] as any[];

      const expectedSettings = {
        subscribeToAudio: hasAudio,
        subscribeToVideo: hasVideo,
        subscribeToCaptions: false,
        videoSettings: {
          preferredResolution: subscribeParams.preferredResolution
            ? {
                width: subscribeParams.preferredResolution[0],
                height: subscribeParams.preferredResolution[1],
              }
            : null,
          preferredFramerate: subscribeParams.preferredFramerate,
        },
      };

      expect(callArgs[0]).toEqual(stream);
      expect(callArgs[1].settings).toEqual(expectedSettings);

      // Verify subscription was stored
      expect(client._sessionSubscriptions.has("test_stream")).toBe(true);
      expect(client._sessionSubscriptions.get("test_stream").equals(subscribeParams)).toBe(true);

      // check we can get a disconnect event from the subscriber
      (subscriberCallbacks.test_stream as SubscriberCallbacks).onDisconnectedCb(subscriber);
      await waitForCondition(() => onSubscriberDisconnectedMock.mock.calls.length > 0);
      expect(onSubscriberDisconnectedMock).toHaveBeenCalledTimes(1);
      expect(onSubscriberDisconnectedMock).toHaveBeenCalledWith(subscriber);
    });
  }

  test("test_vonage_client_subscribe_to_stream_same_and_different_params", async () => {
    // Test VonageClient subscribe_to_stream when subscribing multiple times with same and different parameters.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params);

    const listener = new VonageClientListener();
    client.addListener(listener);
    const onSubscriberConnectedMock = mock(async (..._args: any[]) => {});
    listener.onSubscriberConnected = onSubscriberConnectedMock;

    await client.connect();

    // Add a stream to the session
    const stream = new Stream({ id: "test_stream", connection: DUMMY_CONNECTION });
    client._sessionStreams.set("test_stream", stream);

    // Setup subscriber callbacks
    setupSubscriberCallbacks(client);

    // First subscription with specific parameters
    const subscribeParams1 = new SubscribeSettings({
      subscribeToAudio: true,
      subscribeToVideo: true,
      preferredResolution: [640, 480],
      preferredFramerate: 30,
    });

    const subscriber = mockSubscriber(stream);
    await subscribeNHandleCallbacks(client, "test_stream", subscribeParams1, (callbacks) =>
      callbacks.onConnectedCb(subscriber),
    );
    await waitForCondition(() => onSubscriberConnectedMock.mock.calls.length > 0);
    expect(onSubscriberConnectedMock).toHaveBeenCalledTimes(1);
    expect(onSubscriberConnectedMock).toHaveBeenCalledWith(subscriber);

    // Verify subscribe was called once
    expect(mockClientInstance.subscribe.mock.calls.length).toBe(1);
    expect(client._sessionSubscriptions.has("test_stream")).toBe(true);
    expect(client._sessionSubscriptions.get("test_stream").equals(subscribeParams1)).toBe(true);

    // Subscribe again with SAME parameters - should do nothing
    await client.subscribeToStream("test_stream", subscribeParams1);

    // Verify subscribe was still only called once (no new subscription)
    expect(mockClientInstance.subscribe.mock.calls.length).toBe(1);
    // Verify unsubscribe was NOT called
    expect(mockClientInstance.unsubscribe).not.toHaveBeenCalled();
    // Subscription should remain unchanged
    expect(client._sessionSubscriptions.get("test_stream").equals(subscribeParams1)).toBe(true);

    // Subscribe again with DIFFERENT parameters - should unsubscribe and resubscribe
    const subscribeParams2 = new SubscribeSettings({
      subscribeToAudio: false,
      subscribeToVideo: true,
      preferredResolution: [1280, 720],
      preferredFramerate: 60,
    });

    // Track the current subscribe call count before resubscribing
    const initialSubscribeCount = mockClientInstance.subscribe.mock.calls.length;

    // Start the resubscription
    const resubscribeTask = createTask(() =>
      client.subscribeToStream("test_stream", subscribeParams2),
    );

    // Wait for the new subscribe call to be made
    await waitForCondition(
      () => mockClientInstance.subscribe.mock.calls.length > initialSubscribeCount,
      2,
    );

    // Now trigger the connected callback with the new subscription callbacks
    (subscriberCallbacks.test_stream as SubscriberCallbacks).onConnectedCb(subscriber);
    await resubscribeTask;

    // Verify unsubscribe was called once (to remove old subscription)
    expect(mockClientInstance.unsubscribe).toHaveBeenCalledTimes(1);
    expect(mockClientInstance.unsubscribe).toHaveBeenCalledWith(stream);
    // Verify subscribe was called a second time (for new subscription)
    expect(mockClientInstance.subscribe.mock.calls.length).toBe(2);
    // Verify new subscription parameters are stored
    expect(client._sessionSubscriptions.get("test_stream").equals(subscribeParams2)).toBe(true);

    // Verify the second subscribe call had the new parameters
    const secondCallArgs = mockClientInstance.subscribe.mock.calls.at(-1) as any[];
    const expectedSettings = {
      subscribeToAudio: false,
      subscribeToVideo: true,
      subscribeToCaptions: false,
      videoSettings: {
        preferredResolution: { width: 1280, height: 720 },
        preferredFramerate: 60,
      },
    };
    expect(secondCallArgs[0]).toEqual(stream);
    expect(secondCallArgs[1].settings).toEqual(expectedSettings);
  });

  test("test_vonage_client_subscribe_to_stream_timeout", async () => {
    // Test VonageClient subscribe_to_stream when SDK subscribe times out.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params);

    await client.connect();

    const stream = new Stream({ id: "fail_stream", connection: DUMMY_CONNECTION });
    client._sessionStreams.set("fail_stream", stream);

    setupSubscriberCallbacks(client);

    const subscribeParams = new SubscribeSettings({
      subscribeToAudio: true,
      subscribeToVideo: false,
    });

    // Patch the timeout to be very short for fast test execution
    // the call never gets on_connected_cb or any other callback, it will timeout
    setVideoConnectorTimeout(0.1);
    expect(await raises(client.subscribeToStream("fail_stream", subscribeParams))).toBeInstanceOf(
      TimeoutError,
    );
  });

  test("test_vonage_client_subscribe_to_stream_fails", async () => {
    // Test VonageClient subscribe_to_stream when SDK subscribe fails.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params);

    await client.connect();

    const stream = new Stream({ id: "fail_stream", connection: DUMMY_CONNECTION });
    client._sessionStreams.set("fail_stream", stream);

    setupSubscriberCallbacks(client);
    mockClientInstance.subscribe.mockImplementation(() => false);

    const subscribeParams = new SubscribeSettings({
      subscribeToAudio: true,
      subscribeToVideo: false,
    });
    const err = await raises(client.subscribeToStream("fail_stream", subscribeParams));

    expect(err).toBeInstanceOf(VonageException);
    expect(String(err.message)).toContain("Could not subscribe to stream");
  });

  test("test_vonage_client_subscribe_to_stream_subscriber_error", async () => {
    // Test VonageClient subscribe_to_stream when subscriber reports an error.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params);

    await client.connect();

    const stream = new Stream({ id: "error_stream", connection: DUMMY_CONNECTION });
    client._sessionStreams.set("error_stream", stream);

    setupSubscriberCallbacks(client);

    const subscribeParams = new SubscribeSettings({
      subscribeToAudio: true,
      subscribeToVideo: false,
    });

    // Subscription should raise an exception
    const subscriber = mockSubscriber(stream);
    const err = await raises(
      subscribeNHandleCallbacks(client, "error_stream", subscribeParams, (callbacks) =>
        callbacks.onErrorCb(subscriber, "Connection failed", 1500),
      ),
    );
    expect(err).toBeInstanceOf(VonageException);

    expect(String(err.message)).toContain("Subscriber error");
    expect(String(err.message)).toContain("Connection failed");
    expect(String(err.message)).toContain("(code 1500)");

    // Verify subscription was removed
    expect(client._sessionSubscriptions.has("error_stream")).toBe(false);
  });

  test("test_vonage_client_subscribe_to_stream_subscriber_disconnected_before_connected", async () => {
    // Test VonageClient subscribe_to_stream when subscriber disconnects before connecting.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = await createClient(params);

    await client.connect();

    const stream = new Stream({ id: "dc_stream", connection: DUMMY_CONNECTION });
    client._sessionStreams.set("dc_stream", stream);

    setupSubscriberCallbacks(client);

    // Add listener to track disconnection
    const listener = new VonageClientListener();
    const onSubscriberDisconnectedMock = mock(async (..._args: any[]) => {});
    listener.onSubscriberDisconnected = onSubscriberDisconnectedMock;
    client.addListener(listener);

    const subscribeParams = new SubscribeSettings({
      subscribeToAudio: true,
      subscribeToVideo: false,
    });

    // Subscription should raise an exception
    const subscriber = mockSubscriber(stream);
    const err = await raises(
      subscribeNHandleCallbacks(client, "dc_stream", subscribeParams, (callbacks) =>
        callbacks.onDisconnectedCb(subscriber),
      ),
    );
    expect(err).toBeInstanceOf(VonageException);

    expect(String(err.message)).toContain("disconnected before connecting");

    // Verify subscription was removed
    expect(client._sessionSubscriptions.has("dc_stream")).toBe(false);

    // Verify listener was called
    await waitForCondition(() => onSubscriberDisconnectedMock.mock.calls.length > 0);
    expect(onSubscriberDisconnectedMock).toHaveBeenCalledTimes(1);
    expect(onSubscriberDisconnectedMock).toHaveBeenCalledWith(subscriber);
  });

  test("test_vonage_client_on_stream_received_triggers_listeners", async () => {
    // Test that _on_stream_received_cb triggers on_stream_received listener callbacks.
    const params = new VonageVideoConnectorTransportParams({
      audioInEnabled: true,
      audioInAutoSubscribe: false,
    });
    const client = await createClient(params);

    // Add multiple listeners
    const listener1 = new VonageClientListener();
    const onStreamReceivedMock1 = mock(async (..._args: any[]) => {});
    listener1.onStreamReceived = onStreamReceivedMock1;
    client.addListener(listener1);

    const listener2 = new VonageClientListener();
    const onStreamReceivedMock2 = mock(async (..._args: any[]) => {});
    listener2.onStreamReceived = onStreamReceivedMock2;
    client.addListener(listener2);

    await client.connect();

    const session = new Session({ id: "test_session" });
    const stream = new Stream({ id: "test_stream", connection: DUMMY_CONNECTION });

    // Trigger the callback
    client._onStreamReceivedCb(session, stream);

    // Wait for async processing
    await waitForCondition(
      () =>
        onStreamReceivedMock1.mock.calls.length > 0 && onStreamReceivedMock2.mock.calls.length > 0,
    );

    // Verify both listeners were called
    expect(onStreamReceivedMock1).toHaveBeenCalledTimes(1);
    expect(onStreamReceivedMock1).toHaveBeenCalledWith(session, stream);
    expect(onStreamReceivedMock2).toHaveBeenCalledTimes(1);
    expect(onStreamReceivedMock2).toHaveBeenCalledWith(session, stream);

    // Verify stream was added to session streams
    expect(client._sessionStreams.has("test_stream")).toBe(true);
    expect(client._sessionStreams.get("test_stream")).toEqual(stream);
  });

  const autoSubscribeCombos: [boolean, boolean, boolean][] = [
    [true, false, false],
    [false, true, false],
    [true, true, false],
    [false, false, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
    [false, false, true],
  ];

  for (const [autoAudio, autoVideo, autoCaptions] of autoSubscribeCombos) {
    test(`test_vonage_client_on_stream_received_auto_subscribe[${autoAudio}-${autoVideo}-${autoCaptions}]`, async () => {
      // Test that _on_stream_received_cb auto-subscribes when auto_subscribe is enabled.
      const params = new VonageVideoConnectorTransportParams({
        audioInEnabled: true,
        videoInEnabled: true,
        captionsInEnabled: true,
        audioInAutoSubscribe: autoAudio,
        videoInAutoSubscribe: autoVideo,
        captionsInAutoSubscribe: autoCaptions,
        videoInPreferredResolution: autoVideo ? [640, 480] : null,
        videoInPreferredFramerate: autoVideo ? 25 : null,
      });
      const client = await createClient(params);

      await client.connect();

      setupSubscriberCallbacks(client);

      const session = new Session({ id: "test_session" });
      const stream = new Stream({ id: "auto_sub_stream", connection: DUMMY_CONNECTION });

      // Trigger the callback
      client._onStreamReceivedCb(session, stream);
      await waitForCondition(() => client._sessionStreams.has(stream.id));

      if (!autoAudio && !autoVideo && !autoCaptions) {
        await waitClientAsyncTasks(client);
        // No auto-subscribe should happen
        await waitClientAsyncTasks(client);
        expect(mockClientInstance.subscribe).not.toHaveBeenCalled();
        return;
      }

      // Wait for auto-subscribe to happen
      await waitForCondition(() => "auto_sub_stream" in subscriberCallbacks);

      // Verify subscribe was called
      expect(mockClientInstance.subscribe).toHaveBeenCalledTimes(1);
      const callArgs = calls(mockClientInstance.subscribe)[0] as any[];

      // Verify subscription settings
      const expectedSettings = {
        subscribeToAudio: autoAudio,
        subscribeToVideo: autoVideo,
        subscribeToCaptions: autoCaptions,
        videoSettings: {
          preferredResolution: autoVideo ? { width: 640, height: 480 } : null,
          preferredFramerate: autoVideo ? 25 : null,
        },
      };
      expect(callArgs[0]).toEqual(stream);
      expect(callArgs[1].settings).toEqual(expectedSettings);

      // Verify subscription was stored
      expect(client._sessionSubscriptions.has("auto_sub_stream")).toBe(true);
      expect(client._sessionSubscriptions.get("auto_sub_stream").subscribeToAudio).toBe(autoAudio);
      expect(client._sessionSubscriptions.get("auto_sub_stream").subscribeToVideo).toBe(autoVideo);
      expect(client._sessionSubscriptions.get("auto_sub_stream").subscribeToCaptions).toBe(
        autoCaptions,
      );

      (subscriberCallbacks.auto_sub_stream as SubscriberCallbacks).onConnectedCb(
        mockSubscriber(stream),
      );
      await waitClientAsyncTasks(client);
    });
  }

  test("test_vonage_client_on_stream_received_skips_existing_subscription", async () => {
    // Test that _on_stream_received_cb does not auto-subscribe if stream is already subscribed.
    const params = new VonageVideoConnectorTransportParams({
      audioInEnabled: true,
      audioInAutoSubscribe: true,
    });
    const client = await createClient(params);

    const listener = new VonageClientListener();
    const onStreamReceivedMock = mock(async (..._args: any[]) => {});
    listener.onStreamReceived = onStreamReceivedMock;
    client.addListener(listener);

    await client.connect();

    setupSubscriberCallbacks(client);

    const session = new Session({ id: "test_session" });
    const stream = new Stream({ id: "existing_stream", connection: DUMMY_CONNECTION });

    // Manually add an existing subscription
    client._sessionSubscriptions.set(
      "existing_stream",
      new SubscribeSettings({ subscribeToAudio: true, subscribeToVideo: false }),
    );

    // Trigger the callback
    client._onStreamReceivedCb(session, stream);

    // Wait for listener to be called
    await waitForCondition(() => onStreamReceivedMock.mock.calls.length > 0);
    expect(onStreamReceivedMock).toHaveBeenCalledTimes(1);
    expect(onStreamReceivedMock).toHaveBeenCalledWith(session, stream);

    // Wait to ensure no subscription happens
    await waitClientAsyncTasks(client);

    // Verify subscribe was NOT called (because subscription already exists)
    expect(mockClientInstance.subscribe).not.toHaveBeenCalled();
  });

  test("test_vonage_client_events", async () => {
    // Test VonageClient events
    const params = new VonageVideoConnectorTransportParams({
      audioInEnabled: true,
      audioOutEnabled: true,
      audioInSampleRate: 48000,
      audioInChannels: 2,
    });
    const client = await createClient(params);

    // Mock the connect method to return True
    mockClientInstance.connect.mockImplementation(() => true);
    setupAudioReadyCallback(client, true);
    setupSubscriberCallbacks(client);

    // create a listener
    const listener = new VonageClientListener();
    const onErrorMock = mock(async (..._args: any[]) => {});
    listener.onError = onErrorMock;
    const onAudioInMock = mock(async (..._args: any[]) => {});
    listener.onAudioIn = onAudioInMock;
    const onStreamReceivedMock = mock(async (..._args: any[]) => {});
    listener.onStreamReceived = onStreamReceivedMock;
    const onStreamDroppedMock = mock(async (..._args: any[]) => {});
    listener.onStreamDropped = onStreamDroppedMock;
    const onSubscriberConnectedMock = mock(async (..._args: any[]) => {});
    listener.onSubscriberConnected = onSubscriberConnectedMock;
    const onSubscriberDisconnectedMock = mock(async (..._args: any[]) => {});
    listener.onSubscriberDisconnected = onSubscriberDisconnectedMock;

    client.addListener(listener);

    // connect
    await client.connect();

    expect(connectCallbacks).not.toBeNull();
    const cbs = connectCallbacks as unknown as ConnectCallbacks;

    // Test _on_session_error_cb triggers on_error
    const session = new Session({ id: "test_session" });
    const errorDescription = "Test error description";
    const errorCode = 500;

    cbs.onErrorCb(session, errorDescription, errorCode);
    await waitForCondition(() => onErrorMock.mock.calls.length > 0);

    expect(onErrorMock).toHaveBeenCalledTimes(1);
    expect(onErrorMock).toHaveBeenCalledWith(session, errorDescription, errorCode);
    onErrorMock.mockClear();

    // Test _on_session_audio_data_cb triggers on_audio_in
    const audioBuffer = Int16Array.from([100, 200, 300, 400]);
    const mockAudioDataValue = mockAudioData(audioBuffer, 2, 2, 48000);

    client._onSessionAudioDataCb(session, mockAudioDataValue);
    await waitForCondition(() => onAudioInMock.mock.calls.length > 0);

    expect(onAudioInMock).toHaveBeenCalledTimes(1);
    expect(onAudioInMock).toHaveBeenCalledWith(session, expect.anything());
    const frame = calls(onAudioInMock)[0]?.[1];
    expect(frame.audio).toEqual(toBytes(audioBuffer));
    expect(frame.sampleRate).toBe(48000);
    expect(frame.numChannels).toBe(2);
    onAudioInMock.mockClear();
    // Test _on_stream_received_cb triggers on_stream_received
    const stream = new Stream({ id: "test_stream", connection: DUMMY_CONNECTION });

    client._onStreamReceivedCb(session, stream);
    await waitForCondition(() => onStreamReceivedMock.mock.calls.length > 0);
    expect(onStreamReceivedMock).toHaveBeenCalledTimes(1);
    expect(onStreamReceivedMock).toHaveBeenCalledWith(session, stream);

    await waitForCondition(() => stream.id in subscriberCallbacks);

    expect(stream.id in subscriberCallbacks).toBe(true);
    const callbacks = subscriberCallbacks[stream.id] as SubscriberCallbacks;
    expect(mockClientInstance.subscribe).toHaveBeenCalledTimes(1);
    expect(mockClientInstance.subscribe).toHaveBeenCalledWith(stream, {
      settings: expect.anything(),
      onErrorCb: callbacks.onErrorCb,
      onConnectedCb: callbacks.onConnectedCb,
      onDisconnectedCb: callbacks.onDisconnectedCb,
      onRenderFrameCb: client._onSubscriberVideoDataCb,
      // default mode is mixed, so the per-subscriber audio callback is not registered
      onCaptionTextCb: client._onSubscriberCaptionTextCb,
    });
    onStreamReceivedMock.mockClear();

    let subscriber = mockSubscriber(stream);
    callbacks.onConnectedCb(subscriber);
    await waitForCondition(() => onSubscriberConnectedMock.mock.calls.length > 0);
    expect(onSubscriberConnectedMock).toHaveBeenCalledTimes(1);
    onSubscriberConnectedMock.mockClear();

    // Test _on_subscriber_disconnected_cb triggers on_subscriber_disconnected
    callbacks.onDisconnectedCb(subscriber);
    await waitForCondition(() => onSubscriberDisconnectedMock.mock.calls.length > 0);

    expect(onSubscriberDisconnectedMock).toHaveBeenCalledTimes(1);
    expect(onSubscriberDisconnectedMock).toHaveBeenCalledWith(subscriber);
    onSubscriberDisconnectedMock.mockClear();

    // Test _on_stream_dropped_cb triggers on_stream_dropped
    mockClientInstance.unsubscribe = mock(() => undefined);

    client._onStreamDroppedCb(session, stream);
    await waitForCondition(() => onStreamDroppedMock.mock.calls.length > 0);

    expect(onStreamDroppedMock).toHaveBeenCalledTimes(1);
    expect(onStreamDroppedMock).toHaveBeenCalledWith(session, stream);
    expect(mockClientInstance.unsubscribe).not.toHaveBeenCalled();
    onStreamDroppedMock.mockClear();

    // Test _on_subscriber_connected_cb triggers on_subscriber_connected
    const subscriberStream = new Stream({ id: "subscriber_stream", connection: DUMMY_CONNECTION });
    subscriber = mockSubscriber(subscriberStream);

    // Test error callbacks are logged but don't trigger listener events
    // (these are internal error callbacks, not session errors)
    const publisherStream = new Stream({ id: "publisher_stream", connection: DUMMY_CONNECTION });
    const publisher = mockPublisher(publisherStream);

    // These should not raise exceptions
    client._onPublisherErrorCb(publisher, "publisher error", 400);
    callbacks.onErrorCb(subscriber, "subscriber error", 401);

    await waitClientAsyncTasks(client);
  });

  test("test_vonage_client_on_subscriber_video_data_cb_rgb_format", async () => {
    // Test _on_subscriber_video_data_cb with RGB format video frames.
    const params = new VonageVideoConnectorTransportParams({
      videoInEnabled: true,
      videoInAutoSubscribe: false,
    });
    const client = await createClient(params);

    // Add listener to capture video frames
    const listener = new VonageClientListener();
    const onVideoInMock = mock(async (..._args: any[]) => {});
    listener.onVideoIn = onVideoInMock;
    client.addListener(listener);

    await client.connect();

    // Create a test RGB video frame (4x4, 3 channels)
    const [width, height] = [4, 4];
    const rgbBytes = solidRgb(width, height, 100, 150, 200);

    // Create mock video frame with RGB24 format (which Vonage uses for RGB)
    const mockVideoFrame = {
      frameBuffer: rgbBytes,
      resolution: { width, height },
      format: "RGB24",
    };

    // Create mock subscriber
    const stream = new Stream({ id: "video_stream", connection: DUMMY_CONNECTION });
    const subscriber = mockSubscriber(stream);

    // Trigger the callback
    client._onSubscriberVideoDataCb(subscriber, mockVideoFrame);

    // Wait for async processing
    await waitForCondition(() => onVideoInMock.mock.calls.length > 0);

    // Verify listener was called
    expect(onVideoInMock).toHaveBeenCalledTimes(1);
    const callArgs = calls(onVideoInMock)[0] as any[];
    expect(callArgs[0]).toEqual(subscriber);

    // Get the processed frame
    const processedFrame: UserImageRawFrame = callArgs[1];
    expect(processedFrame.userId).toBe("video_stream");
    expect(processedFrame.size).toEqual([width, height]);
    expect(processedFrame.format).toBe("RGB");

    // Verify BGR to RGB conversion happened
    const processedImage = processedFrame.image;
    expect(processedImage[0]).toBe(200); // R channel (was B in BGR)
    expect(processedImage[1]).toBe(150); // G channel (unchanged)
    expect(processedImage[2]).toBe(100); // B channel (was R in BGR)
  });

  test("test_on_subscriber_audio_data_cb_produces_user_audio_frame", async () => {
    // Test that _on_subscriber_audio_data_cb notifies listeners with a UserAudioRawFrame.
    const params = new VonageVideoConnectorTransportParams({
      audioInEnabled: true,
      audioInSampleRate: 48000,
      audioInChannels: 1,
    });
    const client = await createClient(params);

    const onAudioInPerSubscriberMock = mock(async (..._args: any[]) => {});
    const listener = new VonageClientListener({
      onAudioInPerSubscriber: onAudioInPerSubscriberMock,
    });
    client.addListener(listener);

    const streamId = "subscriber-audio-stream";
    const stream = new Stream({ id: streamId, connection: DUMMY_CONNECTION });
    const subscriber = mockSubscriber(stream);

    const audioBuffer = Int16Array.from([100, 200, 300, 400]);
    const mockAudioDataValue = mockAudioData(audioBuffer, 4, 1, 48000);

    client._onSubscriberAudioDataCb(subscriber, mockAudioDataValue);
    await waitForCondition(() => onAudioInPerSubscriberMock.mock.calls.length > 0);

    expect(onAudioInPerSubscriberMock).toHaveBeenCalledTimes(1);
    const callArgs = calls(onAudioInPerSubscriberMock)[0] as any[];
    expect(callArgs[0]).toEqual(subscriber);

    const frame: UserAudioRawFrame = callArgs[1];
    expect(frame).toBeInstanceOf(UserAudioRawFrame);
    expect(frame.userId).toBe(streamId);
    expect(frame.audio).toEqual(toBytes(audioBuffer));
    expect(frame.sampleRate).toBe(48000);
    expect(frame.numChannels).toBe(1);
  });

  test("test_on_subscriber_audio_data_cb_multiple_subscribers", async () => {
    // Test that audio from different subscribers produces frames with distinct user_ids.
    const params = new VonageVideoConnectorTransportParams({
      audioInEnabled: true,
      audioInSampleRate: 48000,
      audioInChannels: 1,
    });
    const client = await createClient(params);

    const received: UserAudioRawFrame[] = [];

    const onAudioInPerSubscriber = async (
      _subscriber: any,
      frame: UserAudioRawFrame,
    ): Promise<void> => {
      received.push(frame);
    };

    const listener = new VonageClientListener({ onAudioInPerSubscriber });
    client.addListener(listener);

    const audioBuffer = Int16Array.from([1, 2, 3, 4]);
    const mockAudioDataValue = mockAudioData(audioBuffer, 4, 1, 48000);

    const stream1 = new Stream({ id: "stream-1", connection: DUMMY_CONNECTION });
    const stream2 = new Stream({ id: "stream-2", connection: DUMMY_CONNECTION });
    const sub1 = mockSubscriber(stream1);
    const sub2 = mockSubscriber(stream2);

    client._onSubscriberAudioDataCb(sub1, mockAudioDataValue);
    client._onSubscriberAudioDataCb(sub2, mockAudioDataValue);
    await waitForCondition(() => received.length >= 2);

    expect(received.length).toBe(2);
    const userIds = new Set(received.map((f) => f.userId));
    expect(userIds).toEqual(new Set(["stream-1", "stream-2"]));
  });

  test("test_vonage_input_transport_initialization", async () => {
    // Test VonageVideoConnectorInputTransport initialization.
    const params = new VonageVideoConnectorTransportParams();
    const client = new VonageClient(applicationId, sessionId, token, params);

    const transportParams = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const transport: any = new VonageVideoConnectorInputTransport(client, transportParams);

    expect(transport._client).toBe(client);
  });

  test("test_vonage_input_transport_start", async () => {
    // Test VonageVideoConnectorInputTransport start method.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = new VonageClient(applicationId, sessionId, token, params);
    const transport: any = new VonageVideoConnectorInputTransport(client, params);

    // Mock the client connect method
    const clientConnectMock = patchObject(client, "connect", async () => 1);
    const setTransportReadyMock = patchObject(transport, "setTransportReady", async () => {});
    // The transport connects during setup(), before any StartFrame.
    await transport.setup(getFrameProcessorSetup());

    expect(transport._connected).toBe(true);
    expect(clientConnectMock).toHaveBeenCalledTimes(1);
    expect(setTransportReadyMock).not.toHaveBeenCalled();

    const startFrame = new StartFrame();
    await transport.start(startFrame);

    expect(setTransportReadyMock).toHaveBeenCalledTimes(1);
    expect(setTransportReadyMock).toHaveBeenCalledWith(startFrame);
  });

  test("test_vonage_input_transport_stop", async () => {
    // Test VonageVideoConnectorInputTransport stop method.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = new VonageClient(applicationId, sessionId, token, params);
    const transport: any = new VonageVideoConnectorInputTransport(client, params);
    transport._listenerId = 1;
    transport._connected = true;

    const clientDisconnectMock = patchObject(client, "disconnect", async () => {});
    const removeListenerMock = patchObject(client, "removeListener", () => undefined);

    const endFrame = new EndFrame();
    await transport.stop(endFrame);

    expect(clientDisconnectMock).toHaveBeenCalledTimes(1);
    expect(removeListenerMock).toHaveBeenCalledTimes(1);
    expect(removeListenerMock).toHaveBeenCalledWith(1);
    expect(transport._connected).toBe(false);
  });

  test("test_vonage_input_transport_cancel", async () => {
    // Test VonageVideoConnectorInputTransport cancel method.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const client = new VonageClient(applicationId, sessionId, token, params);

    const transport: any = new VonageVideoConnectorInputTransport(client, params);
    transport._listenerId = 1;
    transport._connected = true;

    // Mock the client disconnect method
    const clientDisconnectMock = patchObject(client, "disconnect", async () => {});
    const removeListenerMock = patchObject(client, "removeListener", () => undefined);

    const cancelFrame = new CancelFrame();
    await transport.cancel(cancelFrame);

    expect(clientDisconnectMock).toHaveBeenCalledTimes(1);
    expect(removeListenerMock).toHaveBeenCalledTimes(1);
    expect(removeListenerMock).toHaveBeenCalledWith(1);
    expect(transport._connected).toBe(false);
  });

  const mixedCbCases: [AudioInFrameSource | null, boolean][] = [
    [null, true], // default mode is mixed
    [AudioInFrameSource.MIXED, true],
    [AudioInFrameSource.BOTH, true],
    [AudioInFrameSource.INDIVIDUAL, false],
  ];

  for (const [audioInFrameSource, expectMixedCb] of mixedCbCases) {
    test(`test_vonage_client_registers_mixed_audio_cb_by_mode[${audioInFrameSource}-${expectMixedCb}]`, async () => {
      // Test that the session mixed audio callback is registered only when the mode wants it.
      const paramsOptions: Obj = { audioInEnabled: true };
      if (audioInFrameSource !== null) {
        paramsOptions.audioInFrameSource = audioInFrameSource;
      }
      const params = new VonageVideoConnectorTransportParams(paramsOptions);
      const client = await createClient(params);

      await client.connect();

      const connectKwargs = calls(mockClientInstance.connect).at(-1)?.[0] as Obj;
      if (expectMixedCb) {
        expect(connectKwargs.onAudioDataCb).toBe(client._onSessionAudioDataCb);
      } else {
        expect("onAudioDataCb" in connectKwargs).toBe(false);
      }
    });
  }

  const individualCbCases: [AudioInFrameSource | null, boolean][] = [
    [null, false], // default mode is mixed
    [AudioInFrameSource.MIXED, false],
    [AudioInFrameSource.INDIVIDUAL, true],
    [AudioInFrameSource.BOTH, true],
  ];

  for (const [audioInFrameSource, expectIndividualCb] of individualCbCases) {
    test(`test_vonage_client_registers_per_subscriber_audio_cb_by_mode[${audioInFrameSource}-${expectIndividualCb}]`, async () => {
      // Test that the per-subscriber audio callback is registered only when the mode wants it.
      //
      // The stream is still audio-subscribed regardless of mode so the mixer keeps being fed.
      const paramsOptions: Obj = { audioInEnabled: true };
      if (audioInFrameSource !== null) {
        paramsOptions.audioInFrameSource = audioInFrameSource;
      }
      const params = new VonageVideoConnectorTransportParams(paramsOptions);
      const client = await createClient(params);

      await client.connect();

      const streamId = "audio-stream";
      await subscribeNHandleCallbacks(
        client,
        streamId,
        new SubscribeSettings({ subscribeToAudio: true }),
        (callbacks) =>
          callbacks.onConnectedCb(
            mockSubscriber(new Stream({ id: streamId, connection: DUMMY_CONNECTION })),
          ),
      );

      const subscribeKwargs = calls(mockClientInstance.subscribe).at(-1)?.[1] as Obj;
      if (expectIndividualCb) {
        expect(subscribeKwargs.onAudioDataCb).toBe(client._onSubscriberAudioDataCb);
      } else {
        expect("onAudioDataCb" in subscribeKwargs).toBe(false);
      }
      // audio subscription itself is independent of the frame mode
      expect(subscribeKwargs.settings.subscribeToAudio).toBe(true);
    });
  }

  test("test_vonage_output_transport_initialization", async () => {
    // Test VonageVideoConnectorOutputTransport initialization.
    const params = new VonageVideoConnectorTransportParams();
    const client = new VonageClient(applicationId, sessionId, token, params);

    const transportParams = new VonageVideoConnectorTransportParams({ audioOutEnabled: true });
    const transport: any = new VonageVideoConnectorOutputTransport(client, transportParams);

    expect(transport._client).toBe(client);
  });

  test("test_vonage_output_transport_start", async () => {
    // Test VonageVideoConnectorOutputTransport start method.
    const params = new VonageVideoConnectorTransportParams();
    const client = new VonageClient(applicationId, sessionId, token, params);

    const transportParams = new VonageVideoConnectorTransportParams({ audioOutEnabled: true });
    const transport: any = new VonageVideoConnectorOutputTransport(client, transportParams);

    const clientConnectMock = patchObject(client, "connect", async () => 1);
    const setTransportReadyMock = patchObject(transport, "setTransportReady", async () => {});
    // The transport connects during setup(), before any StartFrame.
    await transport.setup(getFrameProcessorSetup());

    expect(clientConnectMock).toHaveBeenCalledTimes(1);
    expect(setTransportReadyMock).not.toHaveBeenCalled();

    const startFrame = new StartFrame();
    await transport.start(startFrame);

    expect(setTransportReadyMock).toHaveBeenCalledTimes(1);
    expect(setTransportReadyMock).toHaveBeenCalledWith(startFrame);
  });

  test("test_vonage_output_transport_write_audio_frame", async () => {
    // Test VonageVideoConnectorOutputTransport writing an audio frame.
    const params = new VonageVideoConnectorTransportParams({
      audioOutSampleRate: 48000,
      audioOutChannels: 2,
      audioOutEnabled: true,
    });
    const client = new VonageClient(applicationId, sessionId, token, params);

    const clientWriteAudioMock = patchObject(client, "writeAudio", async () => {});
    const transportParams = new VonageVideoConnectorTransportParams({ audioOutEnabled: true });
    const transport: any = new VonageVideoConnectorOutputTransport(client, transportParams);
    transport._connected = true;

    // Create a mock audio frame
    const audioFrame = new OutputAudioRawFrame({
      audio: Uint8Array.from([0, 1, 2, 3]),
      sampleRate: 16000,
      numChannels: 1,
    });

    await transport.writeFrame(audioFrame);

    // Verify audio was written to client
    expect(clientWriteAudioMock).toHaveBeenCalledTimes(1);
    expect(clientWriteAudioMock).toHaveBeenCalledWith(audioFrame);
  });

  test("test_vonage_output_transport_write_video_frame_not_connected", async () => {
    // Test VonageVideoConnectorOutputTransport writing a video frame when not connected.
    const transport = await createOutputTransport(
      new VonageVideoConnectorTransportParams({ videoOutEnabled: true }),
    );
    const client = transport._client;

    // Create a test video frame
    const [width, height] = [640, 480];
    const videoFrame = new OutputImageRawFrame({
      image: solidRgb(width, height, 100, 150, 200),
      size: [width, height],
      format: "RGB",
    });

    const writeVideoMock = patchObject(client, "writeVideo", async () => true);
    await transport.stop(new EndFrame());
    const result = await transport.writeFrame(videoFrame);

    // Should return False when not connected
    expect(result).toBe(false);
    expect(writeVideoMock).not.toHaveBeenCalled();
  });

  test("test_vonage_output_transport_write_video_frame_connected", async () => {
    // Test VonageVideoConnectorOutputTransport writing a video frame when connected.
    const transport = await createOutputTransport(
      new VonageVideoConnectorTransportParams({
        videoOutEnabled: true,
        videoOutWidth: 640,
        videoOutHeight: 480,
        videoOutColorFormat: "RGB",
      }),
    );
    const client = transport._client;

    // Create a test video frame
    const [width, height] = [640, 480];
    const videoFrame = new OutputImageRawFrame({
      image: solidRgb(width, height, 100, 150, 200),
      size: [width, height],
      format: "RGB",
    });

    const writeVideoMock = patchObject(client, "writeVideo", async () => true);
    transport._connected = true;
    const result = await transport.writeFrame(videoFrame);

    // Should return True and call write_video when connected
    expect(result).toBe(true);
    expect(writeVideoMock).toHaveBeenCalledTimes(1);
    expect(writeVideoMock).toHaveBeenCalledWith(videoFrame);
  });

  test("test_vonage_output_transport_write_video_frame_invalid_size", async () => {
    // Test VonageVideoConnectorOutputTransport writing a video frame with invalid size.
    const transport = await createOutputTransport(
      new VonageVideoConnectorTransportParams({
        videoOutEnabled: true,
        videoOutWidth: 640,
        videoOutHeight: 480,
        videoOutColorFormat: "RGB",
      }),
    );

    // Create a video frame with incorrect size
    const [width, height] = [320, 240]; // Different from expected 640x480
    const videoFrame = new OutputImageRawFrame({
      image: new Uint8Array(width * height * 3),
      size: [width, height],
      format: "RGB",
    });

    transport._connected = true;
    const result = await transport.writeFrame(videoFrame);

    // Should return False for invalid size
    expect(result).toBe(false);
  });

  test("test_vonage_output_transport_write_video_frame_invalid_format", async () => {
    // Test VonageVideoConnectorOutputTransport writing a video frame with invalid format.
    const transport = await createOutputTransport(
      new VonageVideoConnectorTransportParams({
        videoOutEnabled: true,
        videoOutWidth: 640,
        videoOutHeight: 480,
        videoOutColorFormat: "YCbCr",
      }),
    );

    // Create a video frame with incorrect size
    const [width, height] = [320, 240]; // Different from expected 640x480
    const videoFrame = new OutputImageRawFrame({
      image: new Uint8Array(width * height * 3),
      size: [width, height],
      format: "RGB",
    });

    transport._connected = true;
    const result = await transport.writeFrame(videoFrame);

    // Should return False for invalid size
    expect(result).toBe(false);
  });

  test("test_vonage_output_transport_process_frame_with_interruption", async () => {
    // Test VonageVideoConnectorOutputTransport process_frame method with InterruptionFrame.
    const transport = await createOutputTransport(
      new VonageVideoConnectorTransportParams({ audioOutEnabled: true }),
    );
    const client = transport._client;

    const clearBuffersMock = patchObject(client, "clearMediaBuffers");
    patchObject(client, "connect", async () => {});
    await transport.start(new StartFrame());
    const interruptionFrame = new InterruptionFrame();
    await transport.processFrame(interruptionFrame, FrameDirection.DOWNSTREAM);

    // Verify clear_media_buffers was called
    expect(clearBuffersMock).toHaveBeenCalledTimes(1);
  });

  test("test_vonage_output_transport_process_frame_without_interruption", async () => {
    // Test VonageVideoConnectorOutputTransport process_frame method with non-interruption frame.
    const transport = await createOutputTransport(
      new VonageVideoConnectorTransportParams({ audioOutEnabled: true }),
    );
    const client = transport._client;

    const clearBuffersMock = patchObject(client, "clearMediaBuffers");
    const audioFrame = new OutputAudioRawFrame({
      audio: Uint8Array.from([0, 1, 2, 3]),
      sampleRate: 16000,
      numChannels: 1,
    });
    await transport.processFrame(audioFrame, FrameDirection.DOWNSTREAM);

    // Verify clear_media_buffers was NOT called for non-interruption frames
    expect(clearBuffersMock).not.toHaveBeenCalled();
  });

  test("test_vonage_output_transport_process_frame_when_not_connected", async () => {
    // Test VonageVideoConnectorOutputTransport process_frame method when not connected.
    const transport = await createOutputTransport(
      new VonageVideoConnectorTransportParams({ audioOutEnabled: true }),
    );
    await transport.stop(new EndFrame()); // Ensure transport is not connected
    const client = transport._client;

    const clearBuffersMock = patchObject(client, "clearMediaBuffers");
    const interruptionFrame = new InterruptionFrame();
    await transport.processFrame(interruptionFrame, FrameDirection.DOWNSTREAM);

    // Verify clear_media_buffers was NOT called when not connected
    expect(clearBuffersMock).not.toHaveBeenCalled();
  });

  test("test_vonage_output_transport_interruption_with_clear_buffers_disabled", async () => {
    // Test VonageVideoConnectorOutputTransport with clear_buffers_on_interruption=False.
    const transport = await createOutputTransport(
      new VonageVideoConnectorTransportParams({
        audioOutEnabled: true,
        clearBuffersOnInterruption: false,
      }),
    );
    const client = transport._client;

    const clearBuffersMock = patchObject(client, "clearMediaBuffers");
    patchObject(client, "connect", async () => {});
    await transport.start(new StartFrame());
    const interruptionFrame = new InterruptionFrame();
    await transport.processFrame(interruptionFrame, FrameDirection.DOWNSTREAM);

    // Verify clear_media_buffers was NOT called when clear_buffers_on_interruption is False
    expect(clearBuffersMock).not.toHaveBeenCalled();
  });

  test("test_vonage_output_transport_interruption_with_clear_buffers_enabled", async () => {
    // Test VonageVideoConnectorOutputTransport with clear_buffers_on_interruption=True (default).
    const transport = await createOutputTransport(
      new VonageVideoConnectorTransportParams({
        audioOutEnabled: true,
        clearBuffersOnInterruption: true,
      }),
    );
    const client = transport._client;

    const clearBuffersMock = patchObject(client, "clearMediaBuffers");
    patchObject(client, "connect", async () => {});
    await transport.start(new StartFrame());
    const interruptionFrame = new InterruptionFrame();
    await transport.processFrame(interruptionFrame, FrameDirection.DOWNSTREAM);

    // Verify clear_media_buffers was called when clear_buffers_on_interruption is True
    expect(clearBuffersMock).toHaveBeenCalledTimes(1);
  });

  for (const transportType of ["input", "output"] as const) {
    test(`test_vonage_transport_sets_audio_sample_rates_from_setup[${transportType}]`, async () => {
      // Test transport sets audio sample rates from the setup when params are None.
      // Create params with None sample rates
      const params = new VonageVideoConnectorTransportParams({
        audioInEnabled: transportType === "input",
        audioOutEnabled: transportType === "output",
        audioInSampleRate: null,
        audioOutSampleRate: null,
      });
      const create = transportType === "input" ? createInputTransport : createOutputTransport;
      const transport = await create(params, {
        audioInSampleRate: 22050,
        audioOutSampleRate: 44100,
      });

      // Verify both sample rates were set from the setup
      expect(transport._client._audioInSampleRate).toBe(22050);
      expect(transport._client._audioOutSampleRate).toBe(44100);
    });
  }

  for (const transportType of ["input", "output"] as const) {
    test(`test_vonage_transport_doesnt_override_audio_sample_rates[${transportType}]`, async () => {
      // Test transport doesn't override audio sample rates when already set in params.
      // Create params with specific sample rates
      const params = new VonageVideoConnectorTransportParams({
        audioInEnabled: transportType === "input",
        audioOutEnabled: transportType === "output",
        audioInSampleRate: 48000,
        audioOutSampleRate: 16000,
      });
      const create = transportType === "input" ? createInputTransport : createOutputTransport;
      // Set the transport up with sample rates that differ from the params.
      const transport = await create(params, {
        audioInSampleRate: 22050,
        audioOutSampleRate: 44100,
      });

      // Verify sample rates remain as originally set in params
      expect(transport._client._audioInSampleRate).toBe(48000);
      expect(transport._client._audioOutSampleRate).toBe(16000);
    });
  }

  test("test_vonage_transport_initialization", async () => {
    // Test VonageVideoConnectorTransport initialization.
    const params = new VonageVideoConnectorTransportParams({
      audioOutSampleRate: 48000,
      audioOutChannels: 2,
      audioOutEnabled: true,
      sessionEnableMigration: true,
      publisherName: "test-publisher",
      publisherEnableOpusDtx: true,
    });
    const transport = await createTransport(params);

    expect(transport._client).not.toBeNull();
    expect(transport._oneStreamReceived).toBe(false);

    // Verify vonage client was initialized with correct parameters
    const clientParams = transport._client._params;
    expect(clientParams.audioOutSampleRate).toBe(48000);
    expect(clientParams.audioOutChannels).toBe(2);
    expect(clientParams.sessionEnableMigration).toBe(true);
  });

  test("test_vonage_transport_input_output_methods", async () => {
    // Test VonageVideoConnectorTransport input and output methods.
    const params = new VonageVideoConnectorTransportParams();
    const transport = new VonageVideoConnectorTransport(applicationId, sessionId, token, params);

    // Test input method
    const inputTransport = transport.input();
    expect(inputTransport).toBeInstanceOf(VonageVideoConnectorInputTransport);

    // Test output method
    const outputTransport = transport.output();
    expect(outputTransport).toBeInstanceOf(VonageVideoConnectorOutputTransport);

    // Verify they return the same instances on subsequent calls
    expect(transport.input()).toBe(inputTransport);
    expect(transport.output()).toBe(outputTransport);
  });

  test("test_vonage_input_audio_callback", async () => {
    // Test audio input callback processing.
    const params = new VonageVideoConnectorTransportParams({ audioInEnabled: true });
    const transport = await createInputTransport(params);
    const client = transport._client;

    const mockPushAudioFrame = patchObject(transport, "pushAudioFrame", async () => {});
    patchObject(client, "connect", async () => 1);

    const startFrame = new StartFrame();
    await transport.start(startFrame);

    // Create mock audio data
    const audioBuffer = Int16Array.from([100, 200, 300, 400]);
    const audioFrame = new InputAudioRawFrame({
      audio: toBytes(audioBuffer),
      sampleRate: 48000,
      numChannels: 2,
    });

    // Call the audio callback
    await transport._audioInCb(new Session({ id: "session" }), audioFrame);

    expect(mockPushAudioFrame).toHaveBeenCalledTimes(1);
    expect(mockPushAudioFrame).toHaveBeenCalledWith(audioFrame);
  });

  test("test_vonage_input_video_callback", async () => {
    // Test video input callback processing.
    const params = new VonageVideoConnectorTransportParams({ videoInEnabled: true });
    const transport = await createInputTransport(params);
    const client = transport._client;

    const mockPushVideoFrame = patchObject(transport, "pushVideoFrame", async () => {});
    patchObject(client, "connect", async () => 1);

    const startFrame = new StartFrame();
    await transport.start(startFrame);

    // Create mock video frame
    const [width, height] = [640, 480];
    const videoFrame = new UserImageRawFrame({
      userId: "test-user",
      image: solidRgb(width, height, 100, 150, 200),
      size: [width, height],
      format: "RGB",
    });

    // Create mock subscriber
    const stream = new Stream({ id: "video_stream", connection: DUMMY_CONNECTION });
    const subscriber = mockSubscriber(stream);

    // Call the video callback
    await transport._videoInCb(subscriber, videoFrame);

    expect(mockPushVideoFrame).toHaveBeenCalledTimes(1);
    expect(mockPushVideoFrame).toHaveBeenCalledWith(videoFrame);
  });

  test("test_vonage_transport_event_handlers", async () => {
    // Test VonageVideoConnectorTransport event handlers.
    const params = new VonageVideoConnectorTransportParams();
    const transport = await createTransport(params);

    const mockCallEventHandler = patchObject(transport, "_callEventHandler", async () => {});

    // Test session events
    const mockSession = { id: "session-123" };

    await transport._onConnected(mockSession);
    expect(mockCallEventHandler).toHaveBeenLastCalledWith("on_joined", {
      sessionId: "session-123",
    });

    await transport._onDisconnected(mockSession);
    expect(mockCallEventHandler).toHaveBeenLastCalledWith("on_left", { sessionId: "session-123" });

    await transport._onError(mockSession, "test error", 500);
    expect(mockCallEventHandler).toHaveBeenLastCalledWith("on_error", "test error");

    // Test stream events
    const mockConnection = { data: "connection-data-123" };
    const mockStream = { id: "stream-456", connection: mockConnection };

    await transport._onStreamReceived(mockSession, mockStream);
    // Should call both first participant and participant joined events
    const expectedCalls = [
      [
        "on_first_participant_joined",
        {
          sessionId: "session-123",
          streamId: "stream-456",
          connectionData: "connection-data-123",
        },
      ],
      [
        "on_participant_joined",
        {
          sessionId: "session-123",
          streamId: "stream-456",
          connectionData: "connection-data-123",
        },
      ],
    ];
    expect(calls(mockCallEventHandler as any).slice(3, 5)).toEqual(expectedCalls);

    await transport._onStreamDropped(mockSession, mockStream);
    expect(mockCallEventHandler).toHaveBeenLastCalledWith("on_participant_left", {
      sessionId: "session-123",
      streamId: "stream-456",
      connectionData: "connection-data-123",
    });

    // Test subscriber events
    const mockSubscriberValue = {
      stream: { id: "subscriber-789", connection: { data: "subscriber-conn-data" } },
    };

    await transport._onSubscriberConnected(mockSubscriberValue);
    expect(mockCallEventHandler).toHaveBeenLastCalledWith("on_client_connected", {
      subscriberId: "subscriber-789",
      streamId: "subscriber-789",
      connectionData: "subscriber-conn-data",
    });

    await transport._onSubscriberDisconnected(mockSubscriberValue);
    expect(mockCallEventHandler).toHaveBeenLastCalledWith("on_client_disconnected", {
      subscriberId: "subscriber-789",
      streamId: "subscriber-789",
      connectionData: "subscriber-conn-data",
    });
  });

  test("test_vonage_transport_pushes_client_connected_frame", async () => {
    // A subscriber connecting pushes a ClientConnectedFrame from the input.
    const params = new VonageVideoConnectorTransportParams();
    const transport = await createTransport(params);
    transport.input();

    const mockSubscriberValue = {
      stream: { id: "subscriber-789", connection: { data: "subscriber-conn-data" } },
    };

    const pushFrame = patchObject(transport._input, "pushFrame", async () => {});
    await transport._onSubscriberConnected(mockSubscriberValue);

    expect(pushFrame).toHaveBeenCalledTimes(1);
    expect(calls(pushFrame as any)[0]?.[0]).toBeInstanceOf(ClientConnectedFrame);
  });

  test("test_vonage_transport_first_participant_flag", async () => {
    // Test that first participant event is only called once.
    const params = new VonageVideoConnectorTransportParams();
    const transport = await createTransport(params);

    const mockCallEventHandler = patchObject(transport, "_callEventHandler", async () => {});

    const mockSession = { id: "session-123" };

    const mockStream1 = { id: "stream-456", connection: { data: "conn-data-1" } };
    const mockStream2 = { id: "stream-789", connection: { data: "conn-data-2" } };

    // First stream should trigger first participant event
    await transport._onStreamReceived(mockSession, mockStream1);
    expect(transport._oneStreamReceived).toBe(true);

    // Reset mock to check second stream
    mockCallEventHandler.mockClear();

    // Second stream should not trigger first participant event
    await transport._onStreamReceived(mockSession, mockStream2);
    expect(mockCallEventHandler).toHaveBeenCalledTimes(1);
    expect(mockCallEventHandler).toHaveBeenCalledWith("on_participant_joined", {
      sessionId: "session-123",
      streamId: "stream-789",
      connectionData: "conn-data-2",
    });
  });
});

describe("TestAudioNormalization", () => {
  // Test cases for audio normalization functions.

  test("test_audio_props_creation", () => {
    // Test AudioProps dataclass creation.
    const props = new AudioProps({ sampleRate: 48000, isStereo: true });
    expect(props.sampleRate).toBe(48000);
    expect(props.isStereo).toBe(true);

    const propsMono = new AudioProps({ sampleRate: 16000, isStereo: false });
    expect(propsMono.sampleRate).toBe(16000);
    expect(propsMono.isStereo).toBe(false);
  });

  test("test_process_audio_channels_mono_to_stereo", () => {
    // Test converting mono audio to stereo.
    // Create mono audio (4 samples)
    const monoAudio = Int16Array.from([100, 200, 300, 400]);

    const current = new AudioProps({ sampleRate: 48000, isStereo: false });
    const target = new AudioProps({ sampleRate: 48000, isStereo: true });

    const result = processAudioChannels(monoAudio, current, target);

    // Should duplicate each sample
    const expected = Int16Array.from([100, 100, 200, 200, 300, 300, 400, 400]);
    expect(result).toEqual(expected);
  });

  test("test_process_audio_channels_stereo_to_mono", () => {
    // Test converting stereo audio to mono.
    // Create stereo audio (2 frames, 4 samples total)
    const stereoAudio = Int16Array.from([100, 200, 300, 400]);

    const current = new AudioProps({ sampleRate: 48000, isStereo: true });
    const target = new AudioProps({ sampleRate: 48000, isStereo: false });

    const result = processAudioChannels(stereoAudio, current, target);

    // Should average each stereo pair: (100+200)/2=150, (300+400)/2=350
    const expected = Int16Array.from([150, 350]);
    expect(result).toEqual(expected);
  });

  test("test_process_audio_channels_same_format", () => {
    // Test when source and target have the same channel format.
    const audio = Int16Array.from([100, 200, 300, 400]);

    // Test mono to mono
    let current = new AudioProps({ sampleRate: 48000, isStereo: false });
    let target = new AudioProps({ sampleRate: 48000, isStereo: false });
    let result = processAudioChannels(audio, current, target);
    expect(result).toEqual(audio);

    // Test stereo to stereo
    current = new AudioProps({ sampleRate: 48000, isStereo: true });
    target = new AudioProps({ sampleRate: 48000, isStereo: true });
    result = processAudioChannels(audio, current, target);
    expect(result).toEqual(audio);
  });

  test("test_process_audio_same_sample_rate", async () => {
    // Test process_audio when sample rates are the same.
    const mockResamplerInstance = { resample: mock(async (..._args: any[]) => new Uint8Array()) };

    const audio = Int16Array.from([100, 200, 300, 400]);
    const current = new AudioProps({ sampleRate: 48000, isStereo: false });
    const target = new AudioProps({ sampleRate: 48000, isStereo: true });

    const result = await processAudio(mockResamplerInstance as any, audio, current, target);

    // Should only do channel conversion, no resampling
    const expected = Int16Array.from([100, 100, 200, 200, 300, 300, 400, 400]);
    expect(result).toEqual(expected);

    // Resampler should not be called
    expect(mockResamplerInstance.resample).not.toHaveBeenCalled();
  });

  test("test_process_audio_different_sample_rate_mono", async () => {
    // Test process_audio with different sample rates (mono).
    const mockResamplerInstance = {
      resample: mock(async (..._args: any[]) => Uint8Array.from([0x64, 0x00, 0xc8, 0x00])),
    }; // 100, 200 in bytes

    const audio = Int16Array.from([150, 250, 350, 450]);
    const current = new AudioProps({ sampleRate: 48000, isStereo: false });
    const target = new AudioProps({ sampleRate: 16000, isStereo: false });

    const result = await processAudio(mockResamplerInstance as any, audio, current, target);

    // Should resample the audio
    const expected = Int16Array.from([100, 200]);
    expect(result).toEqual(expected);

    // Resampler should be called with correct parameters
    expect(mockResamplerInstance.resample).toHaveBeenCalledTimes(1);
    expect(mockResamplerInstance.resample).toHaveBeenCalledWith(toBytes(audio), 48000, 16000);
  });

  test("test_process_audio_different_sample_rate_stereo_to_mono", async () => {
    // Test process_audio with different sample rates and channel conversion.
    // Return resampled mono data
    const mockResamplerInstance = {
      resample: mock(async (..._args: any[]) => Uint8Array.from([0x64, 0x00, 0xc8, 0x00])),
    }; // 100, 200 in bytes

    // Stereo audio: 2 frames with left/right channels
    const audio = Int16Array.from([100, 200, 300, 400]); // L1=100, R1=200, L2=300, R2=400
    const current = new AudioProps({ sampleRate: 48000, isStereo: true });
    const target = new AudioProps({ sampleRate: 16000, isStereo: false });

    const result = await processAudio(mockResamplerInstance as any, audio, current, target);

    // Should convert to mono first, then resample
    const expected = Int16Array.from([100, 200]);
    expect(result).toEqual(expected);

    // Resampler should be called with mono audio
    const expectedMono = Int16Array.from([150, 350]); // (100+200)/2, (300+400)/2
    expect(mockResamplerInstance.resample).toHaveBeenCalledTimes(1);
    expect(mockResamplerInstance.resample).toHaveBeenCalledWith(
      toBytes(expectedMono),
      48000,
      16000,
    );
  });

  test("test_process_audio_different_sample_rate_mono_to_stereo", async () => {
    // Test process_audio with different sample rates converting mono to stereo.
    // Return resampled mono data
    const mockResamplerInstance = {
      resample: mock(async (..._args: any[]) => Uint8Array.from([0x64, 0x00, 0xc8, 0x00])),
    }; // 100, 200 in bytes

    const audio = Int16Array.from([150, 250]);
    const current = new AudioProps({ sampleRate: 48000, isStereo: false });
    const target = new AudioProps({ sampleRate: 16000, isStereo: true });

    const result = await processAudio(mockResamplerInstance as any, audio, current, target);

    // Should resample first (mono), then convert to stereo
    const expected = Int16Array.from([100, 100, 200, 200]);
    expect(result).toEqual(expected);

    // Resampler should be called with mono audio
    expect(mockResamplerInstance.resample).toHaveBeenCalledTimes(1);
    expect(mockResamplerInstance.resample).toHaveBeenCalledWith(toBytes(audio), 48000, 16000);
  });

  test("test_check_audio_data_valid_mono_bytes", () => {
    // Test check_audio_data with valid mono audio as bytes.
    // 4 frames of mono 16-bit audio (8 bytes total)
    const buffer = Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]);

    // Should not raise any exception
    checkAudioData(buffer, 4, 1);
  });

  test("test_check_audio_data_valid_stereo_bytes", () => {
    // Test check_audio_data with valid stereo audio as bytes.
    // 2 frames of stereo 16-bit audio (8 bytes total)
    const buffer = Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]);

    // Should not raise any exception
    checkAudioData(buffer, 2, 2);
  });

  test("test_check_audio_data_valid_memoryview", () => {
    // Test check_audio_data with valid audio as memoryview.
    // Create int16 memoryview (2 bytes per sample)
    const buffer = Int16Array.from([100, 200, 300, 400]);

    // Should not raise any exception
    checkAudioData(buffer, 4, 1); // 4 mono frames
    checkAudioData(buffer, 2, 2); // 2 stereo frames
  });

  test("test_check_audio_data_invalid_channels", () => {
    // Test check_audio_data with invalid number of channels.
    const buffer = Uint8Array.from([0, 1, 2, 3]);

    // Should raise ValueError for invalid channel counts
    expect(() => checkAudioData(buffer, 2, 3)).toThrow("mono or stereo"); // 3 channels not supported

    expect(() => checkAudioData(buffer, 2, 0)).toThrow("mono or stereo"); // 0 channels not supported
  });

  test("test_check_audio_data_invalid_bit_depth_bytes", () => {
    // Test check_audio_data with invalid bit depth using bytes.
    // 2 frames of mono audio with 1 byte per sample (8-bit)
    const buffer = Uint8Array.from([0, 1]);

    expect(() => checkAudioData(buffer, 2, 1)).toThrow("16 bit PCM");
    expect(() => checkAudioData(buffer, 2, 1)).toThrow("got 8 bit");
  });

  test("test_check_audio_data_invalid_bit_depth_memoryview", () => {
    // Test check_audio_data with invalid bit depth using memoryview.
    // Create uint8 memoryview (1 byte per sample)
    const buffer = Uint8Array.from([100, 200]);

    expect(() => checkAudioData(buffer, 2, 1)).toThrow("16 bit PCM");
    expect(() => checkAudioData(buffer, 2, 1)).toThrow("got 8 bit");
  });

  test("test_check_audio_data_buffer_size_mismatch", () => {
    // Test check_audio_data with buffer size that doesn't match expected size.
    // 3 bytes total, but expecting 2 frames of mono 16-bit (should be 4 bytes)
    const buffer = Uint8Array.from([0, 1, 2]);

    // Should detect that 3 bytes / (2 frames * 1 channel) = 1.5 bytes per sample
    // which gets truncated to 1 byte per sample = 8 bit
    expect(() => checkAudioData(buffer, 2, 1)).toThrow("16 bit PCM");
  });
});

describe("TestColorspaceConversion", () => {
  // Test cases for image colorspace conversion functions.

  test("test_same_format_no_conversion", () => {
    // Test that conversion with same source and target format returns original image.
    const [width, height] = [4, 4];
    const imageData = randomBytes(width * height * 3);

    // Test all formats with themselves
    for (const fmt of Object.values(ImageFormat)) {
      const result = imageColorspaceConversion(imageData, [width, height], fmt, fmt);
      expect(result).toEqual(imageData);
    }
  });

  test("test_rgb_to_bgr_conversion", () => {
    // Test RGB to BGR conversion.
    const [width, height] = [2, 2];
    // Create a simple RGB image with distinct colors
    const rgbImage = u8([
      [
        [255, 0, 0],
        [0, 255, 0],
      ], // Red, Green
      [
        [0, 0, 255],
        [255, 255, 0],
      ], // Blue, Yellow
    ]);

    const result = imageColorspaceConversion(
      rgbImage,
      [width, height],
      ImageFormat.RGB,
      ImageFormat.BGR,
    );

    // Expected BGR: R and B channels swapped
    const expected = u8([
      [
        [0, 0, 255],
        [0, 255, 0],
      ], // Blue, Green (unchanged)
      [
        [255, 0, 0],
        [0, 255, 255],
      ], // Red, Cyan
    ]);

    expect(result).not.toBeNull();
    expect(result).toEqual(expected);
  });

  test("test_bgr_to_rgb_conversion", () => {
    // Test BGR to RGB conversion (should be same as RGB to BGR).
    const [width, height] = [2, 2];
    const bgrImage = u8([
      [
        [255, 0, 0],
        [0, 255, 0],
      ],
      [
        [0, 0, 255],
        [255, 255, 0],
      ],
    ]);

    const result = imageColorspaceConversion(
      bgrImage,
      [width, height],
      ImageFormat.BGR,
      ImageFormat.RGB,
    );

    // R and B channels should be swapped
    const expected = u8([
      [
        [0, 0, 255],
        [0, 255, 0],
      ],
      [
        [255, 0, 0],
        [0, 255, 255],
      ],
    ]);

    expect(result).not.toBeNull();
    expect(result).toEqual(expected);
  });

  test("test_rgba_to_bgra_conversion", () => {
    // Test RGBA to BGRA conversion.
    const [width, height] = [2, 2];
    const rgbaImage = u8([
      [
        [255, 0, 0, 255],
        [0, 255, 0, 200],
      ], // Red opaque, Green semi-transparent
      [
        [0, 0, 255, 150],
        [255, 255, 0, 100],
      ], // Blue, Yellow
    ]);

    const result = imageColorspaceConversion(
      rgbaImage,
      [width, height],
      ImageFormat.RGBA,
      ImageFormat.BGRA,
    );

    // Expected: R and B swapped, alpha unchanged
    const expected = u8([
      [
        [0, 0, 255, 255],
        [0, 255, 0, 200],
      ],
      [
        [255, 0, 0, 150],
        [0, 255, 255, 100],
      ],
    ]);

    expect(result).not.toBeNull();
    expect(result).toEqual(expected);
  });

  test("test_bgra_to_rgba_conversion", () => {
    // Test BGRA to RGBA conversion.
    const [width, height] = [2, 2];
    const bgraImage = u8([
      [
        [255, 0, 0, 255],
        [0, 255, 0, 200],
      ],
      [
        [0, 0, 255, 150],
        [255, 255, 0, 100],
      ],
    ]);

    const result = imageColorspaceConversion(
      bgraImage,
      [width, height],
      ImageFormat.BGRA,
      ImageFormat.RGBA,
    );

    const expected = u8([
      [
        [0, 0, 255, 255],
        [0, 255, 0, 200],
      ],
      [
        [255, 0, 0, 150],
        [0, 255, 255, 100],
      ],
    ]);

    expect(result).not.toBeNull();
    expect(result).toEqual(expected);
  });

  test("test_planar_yuv420_to_packed_yuv444_conversion", () => {
    // Test planar YUV420 to packed YUV444 conversion.
    const [width, height] = [4, 4];

    // Create YUV420 planar data
    // Y plane: 4x4 = 16 bytes
    const yPlane = [100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 220, 230, 240, 250];

    // U plane: 2x2 = 4 bytes (subsampled)
    const uPlane = [50, 60, 70, 80];

    // V plane: 2x2 = 4 bytes (subsampled)
    const vPlane = [90, 100, 110, 120];

    const yuv420Data = Uint8Array.from([...yPlane, ...uPlane, ...vPlane]);

    const result = imageColorspaceConversion(
      yuv420Data,
      [width, height],
      ImageFormat.PLANAR_YUV420,
      ImageFormat.PACKED_YUV444,
    );

    expect(result).not.toBeNull();
    const at = (row: number, col: number, channel: number): number =>
      (result as Uint8Array)[(row * width + col) * 3 + channel] as number;

    // Check that Y plane values are preserved
    expect(at(0, 0, 0)).toBe(100);
    expect(at(0, 1, 0)).toBe(110);
    expect(at(3, 3, 0)).toBe(250);

    // Check that U and V planes are upsampled (each 2x2 block should have same U/V values)
    // Top-left 2x2 block should have U=50, V=90
    expect(at(0, 0, 1)).toBe(50);
    expect(at(0, 0, 2)).toBe(90);
    expect(at(0, 1, 1)).toBe(50);
    expect(at(0, 1, 2)).toBe(90);
    expect(at(1, 0, 1)).toBe(50);
    expect(at(1, 0, 2)).toBe(90);
    expect(at(1, 1, 1)).toBe(50);
    expect(at(1, 1, 2)).toBe(90);

    // Top-right 2x2 block should have U=60, V=100
    expect(at(0, 2, 1)).toBe(60);
    expect(at(0, 2, 2)).toBe(100);
  });

  test("test_packed_yuv444_to_planar_yuv420_conversion", () => {
    // Test packed YUV444 to planar YUV420 conversion.
    const [width, height] = [4, 4];

    // Create packed YUV444 data (interleaved YUVYUVYUV...)
    // Each pixel has Y, U, V values
    const packedYuv444 = new Uint8Array(height * width * 3);
    const set = (
      rows: [number, number],
      cols: [number, number],
      channel: number,
      value: number,
    ) => {
      for (let r = rows[0]; r < rows[1]; r++) {
        for (let c = cols[0]; c < cols[1]; c++) {
          packedYuv444[(r * width + c) * 3 + channel] = value;
        }
      }
    };

    // Set Y values
    for (let i = 0; i < width * height; i++) {
      packedYuv444[i * 3] = 100 + i;
    }

    // Set U values (will be downsampled)
    set([0, 2], [0, 2], 1, 50); // Top-left block
    set([0, 2], [2, 4], 1, 60); // Top-right block
    set([2, 4], [0, 2], 1, 70); // Bottom-left block
    set([2, 4], [2, 4], 1, 80); // Bottom-right block

    // Set V values (will be downsampled)
    set([0, 2], [0, 2], 2, 90);
    set([0, 2], [2, 4], 2, 100);
    set([2, 4], [0, 2], 2, 110);
    set([2, 4], [2, 4], 2, 120);

    const result = imageColorspaceConversion(
      packedYuv444,
      [width, height],
      ImageFormat.PACKED_YUV444,
      ImageFormat.PLANAR_YUV420,
    );

    expect(result).not.toBeNull();

    // Parse the planar YUV420 result
    const yPlaneSize = width * height;
    const uvPlaneSize = (width / 2) * (height / 2);

    const resultArray = result as Uint8Array;
    const yResult = resultArray.slice(0, yPlaneSize);
    const uResult = resultArray.slice(yPlaneSize, yPlaneSize + uvPlaneSize);
    const vResult = resultArray.slice(yPlaneSize + uvPlaneSize);

    // Check Y plane is preserved
    const expectedY = Uint8Array.from({ length: width * height }, (_, i) => 100 + i);
    expect(yResult).toEqual(expectedY);

    // Check U plane is downsampled (should be 2x2)
    expect(uResult).toEqual(Uint8Array.from([50, 60, 70, 80]));

    // Check V plane is downsampled
    expect(vResult).toEqual(Uint8Array.from([90, 100, 110, 120]));
  });

  test("test_unsupported_conversion_returns_none", () => {
    // Test that unsupported conversions return None.
    const [width, height] = [4, 4];
    const imageData = randomBytes(width * height * 3);

    // Test some unsupported conversions
    let result = imageColorspaceConversion(
      imageData,
      [width, height],
      ImageFormat.RGB,
      ImageFormat.PLANAR_YUV420,
    );
    expect(result).toBeNull();

    result = imageColorspaceConversion(
      imageData,
      [width, height],
      ImageFormat.RGBA,
      ImageFormat.RGB,
    );
    expect(result).toBeNull();

    result = imageColorspaceConversion(
      imageData,
      [width, height],
      ImageFormat.PLANAR_YUV420,
      ImageFormat.BGR,
    );
    expect(result).toBeNull();
  });

  test("test_conversion_with_different_sizes", () => {
    // Test conversions work with different image sizes.
    const testSizes: [number, number][] = [
      [2, 2],
      [4, 4],
      [8, 8],
      [16, 16],
    ];

    for (const [width, height] of testSizes) {
      // Test RGB to BGR
      const rgbImage = randomBytes(height * width * 3);
      const result = imageColorspaceConversion(
        rgbImage,
        [width, height],
        ImageFormat.RGB,
        ImageFormat.BGR,
      );
      expect(result).not.toBeNull();
      expect((result as Uint8Array).length).toBe(width * height * 3);
    }
  });

  test("test_yuv420_to_yuv444_roundtrip_preserves_y_plane", () => {
    // Test that Y plane is preserved in YUV420 -> YUV444 -> YUV420 conversion.
    const [width, height] = [4, 4];

    // Create original YUV420 data
    const yPlaneOrig = Uint8Array.from({ length: width * height }, (_, i) => i);
    const uPlaneOrig = [50, 60, 70, 80];
    const vPlaneOrig = [90, 100, 110, 120];
    const yuv420Orig = Uint8Array.from([...yPlaneOrig, ...uPlaneOrig, ...vPlaneOrig]);

    // Convert to YUV444
    const yuv444 = imageColorspaceConversion(
      yuv420Orig,
      [width, height],
      ImageFormat.PLANAR_YUV420,
      ImageFormat.PACKED_YUV444,
    );
    expect(yuv444).not.toBeNull();

    // Convert back to YUV420
    const yuv420Result = imageColorspaceConversion(
      yuv444 as Uint8Array,
      [width, height],
      ImageFormat.PACKED_YUV444,
      ImageFormat.PLANAR_YUV420,
    );
    expect(yuv420Result).not.toBeNull();

    // Extract Y plane from result
    const yPlaneResult = (yuv420Result as Uint8Array).slice(0, width * height);

    // Y plane should be identical after roundtrip
    expect(yPlaneResult).toEqual(yPlaneOrig);
  });

  test("test_rgb_bgr_roundtrip", () => {
    // Test that RGB -> BGR -> RGB conversion preserves data.
    const [width, height] = [4, 4];
    const rgbOrig = randomBytes(height * width * 3);

    // Convert to BGR
    const bgr = imageColorspaceConversion(
      rgbOrig,
      [width, height],
      ImageFormat.RGB,
      ImageFormat.BGR,
    );
    expect(bgr).not.toBeNull();

    // Convert back to RGB
    const rgbResult = imageColorspaceConversion(
      bgr as Uint8Array,
      [width, height],
      ImageFormat.BGR,
      ImageFormat.RGB,
    );
    expect(rgbResult).not.toBeNull();

    expect(rgbResult).toEqual(rgbOrig);
  });

  test("test_rgba_bgra_roundtrip", () => {
    // Test that RGBA -> BGRA -> RGBA conversion preserves data.
    const [width, height] = [4, 4];
    const rgbaOrig = randomBytes(height * width * 4);

    // Convert to BGRA
    const bgra = imageColorspaceConversion(
      rgbaOrig,
      [width, height],
      ImageFormat.RGBA,
      ImageFormat.BGRA,
    );
    expect(bgra).not.toBeNull();

    // Convert back to RGBA
    const rgbaResult = imageColorspaceConversion(
      bgra as Uint8Array,
      [width, height],
      ImageFormat.BGRA,
      ImageFormat.RGBA,
    );
    expect(rgbaResult).not.toBeNull();

    expect(rgbaResult).toEqual(rgbaOrig);
  });
});
