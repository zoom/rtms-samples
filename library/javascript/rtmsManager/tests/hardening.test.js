import assert from 'node:assert/strict';
import test from 'node:test';
import { FrontendWssManager } from '../FrontendWssManager.js';
import { RTMSManager } from '../RTMSManager.js';
import { RTMSMessageHandler } from '../RTMSMessageHandler.js';
import { computeReconnectDelayMs, mergeMediaConfig } from '../mediaSocket.js';
import { FileLogger } from '../utils/FileLogger.js';
import { MediaEventDispatcher } from '../utils/MediaEventDispatcher.js';
import { RTMSConfigHelper } from '../utils/RTMSConfigHelper.js';

const silentLogger = {
  debug() {},
  error() {},
  info() {},
  log() {},
  warn() {}
};

test('frontend registration fails closed without an authorizer', async () => {
  const manager = new FrontendWssManager({ logger: silentLogger });
  const result = await manager.validateRegistration({
    meetingUUID: 'meeting-1',
    userID: 'user-1'
  });

  assert.deepEqual(result, { authorized: false });
});

test('frontend registration uses canonical identity returned by authorizer', async () => {
  const manager = new FrontendWssManager({
    logger: silentLogger,
    authorizeRegistration: async ({ token }) => ({
      authorized: token === 'valid',
      meetingUUID: 'verified-meeting',
      userID: 'verified-user'
    })
  });
  const result = await manager.validateRegistration({
    meetingUUID: 'untrusted-meeting',
    userID: 'untrusted-user',
    token: 'valid'
  });

  assert.equal(result.authorized, true);
  assert.equal(result.meetingUUID, 'verified-meeting');
  assert.equal(result.userID, 'verified-user');
});

test('frontend broadcast excludes clients that have not registered', () => {
  const manager = new FrontendWssManager({ logger: silentLogger });
  const unauthorizedMessages = [];
  const authorizedMessages = [];
  manager.frontendClients.add({
    readyState: 1,
    send: (message) => unauthorizedMessages.push(message)
  });
  manager.frontendClients.add({
    readyState: 1,
    meetingUUID: 'meeting-1',
    userID: 'user-1',
    send: (message) => authorizedMessages.push(message)
  });

  manager.broadcastToFrontendClients({ type: 'test' });

  assert.equal(unauthorizedMessages.length, 0);
  assert.equal(authorizedMessages.length, 1);
});

test('split media configuration is merged instead of overwritten', () => {
  const audioConfig = mergeMediaConfig({}, { audio: { sample_rate: 1 } }, 'audio');
  const combinedConfig = mergeMediaConfig(audioConfig, { video: { fps: 25 } }, 'video');

  assert.deepEqual(combinedConfig, {
    audio: { sample_rate: 1 },
    video: { fps: 25 }
  });
});

test('config normalization does not mutate legacy caller credentials', () => {
  const input = {
    mediaTypes: 1,
    credentials: {
      meeting: { clientId: 'client', zoomSecretToken: 'secret' },
      websocket: { zoomWSURLForEvents: 'wss://example.test' }
    }
  };

  const normalized = RTMSConfigHelper.normalize(input);

  assert.equal(normalized.credentials.meeting.secretToken, 'secret');
  assert.equal(normalized.credentials.meeting.zoomSecretToken, undefined);
  assert.equal(normalized.credentials.websocket, undefined);
  assert.deepEqual(input.credentials, {
    meeting: { clientId: 'client', zoomSecretToken: 'secret' },
    websocket: { zoomWSURLForEvents: 'wss://example.test' }
  });
});

test('config normalization requires explicit concrete media selection', () => {
  assert.throws(
    () => RTMSConfigHelper.normalize({}),
    /mediaTypes is required/
  );
  assert.throws(
    () => RTMSConfigHelper.normalize({ mediaTypes: 32 }),
    /ALL value 32 is deprecated/
  );
  assert.equal(RTMSConfigHelper.normalize({ mediaTypes: 1 | 8 }).mediaTypes, 9);
});

test('config normalization rejects legacy unified socket options', () => {
  assert.throws(
    () => RTMSConfigHelper.normalize({ mediaTypes: 1, mediaSocketConnectionMode: 'unified' }),
    /Unified RTMS media sockets/
  );
});

test('media dispatcher bounds its queue and drops the oldest event', async () => {
  const emitted = [];
  const dispatcher = new MediaEventDispatcher({
    emit: (_eventName, value) => emitted.push(value),
    logger: silentLogger,
    maxQueueSize: 2
  });

  dispatcher.dispatch('video', 1);
  dispatcher.dispatch('video', 2);
  dispatcher.dispatch('video', 3);

  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.deepEqual(emitted, [2, 3]);
  assert.equal(dispatcher.droppedEvents, 1);
});

test('manager stop waits for handler shutdown before resolving', async () => {
  const manager = new RTMSManager({ logger: silentLogger });
  manager._state = 'STARTED';
  let stopped = false;
  manager.connectionManager.add('stream-1', {
    rtmsType: 'meeting',
    rtmsId: 'meeting-1',
    async stop() {
      await new Promise((resolve) => setTimeout(resolve, 20));
      stopped = true;
    }
  });

  await manager.stop();

  assert.equal(stopped, true);
  assert.equal(manager.connectionManager.size, 0);
  assert.equal(manager._state, 'STOPPED');
});

test('handler stop cancels reconnect timers and waits for socket closure', async () => {
  const handler = Object.create(RTMSMessageHandler.prototype);
  const reconnectTimer = setTimeout(() => {}, 10_000);
  const socket = {
    readyState: 1,
    listeners: new Map(),
    once(event, listener) {
      this.listeners.set(event, listener);
    },
    off(event, listener) {
      if (this.listeners.get(event) === listener) this.listeners.delete(event);
    },
    close() {
      setTimeout(() => {
        this.readyState = 3;
        this.listeners.get('close')?.();
      }, 20);
    },
    terminate() {}
  };
  Object.assign(handler, {
    streamId: 'stream-1',
    rtmsId: 'meeting-1',
    rtmsType: 'meeting',
    shouldReconnect: true,
    signaling: { socket },
    media: {
      video: {
        socket,
        reconnectTimer
      }
    },
    mediaEventDispatcher: { stop() {} },
    audioFiller: null,
    videoFiller: null,
    _signalingReconnectTimer: null,
    _duplicateSignalRetryTimer: null,
    _stopPromise: null
  });

  const startedAt = Date.now();
  await handler.stop();

  assert.equal(handler.media.video.reconnectTimer, null);
  assert.ok(Date.now() - startedAt >= 15);
});

test('media socket reconnect delay uses bounded exponential backoff with jitter', () => {
  const noJitter = { baseMs: 1000, maxMs: 30000, jitterRatio: 0 };
  assert.equal(computeReconnectDelayMs(1, noJitter), 1000);
  assert.equal(computeReconnectDelayMs(2, noJitter), 2000);
  assert.equal(computeReconnectDelayMs(3, noJitter), 4000);
  assert.equal(computeReconnectDelayMs(6, noJitter), 30000);

  const lowJitter = computeReconnectDelayMs(2, { baseMs: 1000, maxMs: 30000, jitterRatio: 0.2, random: () => 0 });
  const highJitter = computeReconnectDelayMs(2, { baseMs: 1000, maxMs: 30000, jitterRatio: 0.2, random: () => 1 });
  assert.equal(lowJitter, 1600);
  assert.equal(highJitter, 2400);
});

test('FileLogger.formatMessage safely formats Error instances and circular objects', () => {
  const err = new Error('boom');
  const formattedErr = FileLogger.formatMessage('failed:', err);
  assert.ok(formattedErr.includes('boom'));
  assert.ok(!formattedErr.includes('{}'));

  const circular = { name: 'loop' };
  circular.self = circular;
  const formattedCircular = FileLogger.formatMessage(circular);
  assert.ok(formattedCircular.includes('loop'));
});
