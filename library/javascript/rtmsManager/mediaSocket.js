import WebSocket from 'ws';
import { generateRTMSSignature } from './utils/signatureHelper.js';
import { buildRtmsEntityPayload } from './utils/rtmsEntityHelper.js';
import { handleMediaMessage } from './mediaSocketMessageHandler.js';
import { FileLogger } from './utils/FileLogger.js';
import { RTMSError } from './utils/RTMSError.js';
import { isAllowedRtmsCallbackUrl } from './utils/rtmsUrlPolicy.js';
import { DEFAULT_RTMS_PROTOCOL_VERSION } from './utils/rtmsProtocolDefinitions.js';

const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 10;

export function computeReconnectDelayMs(
  attempt,
  {
    baseMs = INITIAL_RECONNECT_DELAY_MS,
    maxMs = MAX_RECONNECT_DELAY_MS,
    jitterRatio = 0.2,
    random = Math.random
  } = {}
) {
  const safeAttempt = Math.max(1, Number(attempt) || 1);
  const exponential = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt - 1));
  const jitter = exponential * jitterRatio * (random() * 2 - 1);
  return Math.max(0, Math.round(exponential + jitter));
}

function buildMediaParamsForSocket(configuredMediaParams, mediaType) {
  const paramsBySocketType = {};
  const mediaParamsKey = mediaType === 'sharescreen' ? 'deskshare' : mediaType;
  if (configuredMediaParams?.[mediaParamsKey]) {
    paramsBySocketType[mediaParamsKey] = { ...configuredMediaParams[mediaParamsKey] };
  }

  return paramsBySocketType;
}

export function mergeMediaConfig(currentConfig, mediaParams, mediaType) {
  return { ...(currentConfig || {}), ...mediaParams };
}

/**
 * Connect to a media WebSocket for a specific media type.
 * 
 * SPLIT MODE ONLY: Each media type (audio, video, etc.) gets its own dedicated
 * WebSocket connection. This is the recommended approach for reliability and
 * allows independent reconnection per media type.
 * 
 * @param {string} mediaUrl - WebSocket URL for the media server
 * @param {string} meetingUuid - Meeting UUID
 * @param {string} streamId - RTMS stream ID
 * @param {WebSocket} signalingSocket - The signaling socket (for reference)
 * @param {Object} conn - Connection object
 * @param {string} clientId - Zoom client ID
 * @param {string} clientSecret - Zoom client secret
 * @param {string} mediaType - Media type: 'audio', 'video', 'sharescreen', 'transcript', 'chat'
 * @param {number} mediaTypeFlag - Bitmask flag for this media type
 * @param {Function} emit - Event emitter function
 */
export function connectToMediaWebSocket(
  mediaUrl,
  meetingUuid,
  streamId,
  signalingSocket,
  conn,
  clientId,
  clientSecret,
  mediaType,
  mediaTypeFlag,
  emit
) {
  FileLogger.log(`[Media] [${conn.rtmsType},${meetingUuid},${streamId}] Connecting ${mediaType} socket to ${mediaUrl}...`);

  // Each media type gets its own connection object
  const mediaObj = conn.media[mediaType] || { socket: null, state: 'idle', url: mediaUrl };
  if (!conn.media[mediaType]) conn.media[mediaType] = mediaObj;
  if (mediaObj.reconnectTimer) {
    clearTimeout(mediaObj.reconnectTimer);
    mediaObj.reconnectTimer = null;
  }

  if (!isAllowedRtmsCallbackUrl(mediaUrl)) {
    FileLogger.error(`[Media] [${conn.rtmsType},${meetingUuid},${streamId}] Refusing media URL outside allowlist: ${mediaUrl}`);
    emit('error', RTMSError.fromCode('CONNECTION_FAILED', { meetingId: meetingUuid, streamId }));
    return;
  }

  const mediaWs = new WebSocket(mediaUrl);

  mediaObj.socket = mediaWs;
  mediaObj.state = 'connecting';
  mediaObj.url = mediaUrl;
  mediaObj.mediaTypeFlag = mediaTypeFlag;

  mediaWs.on('open', () => {
    if (!conn.shouldReconnect) {
      FileLogger.warn(`[Media] [${conn.rtmsType},${meetingUuid},${streamId}] Aborting open: RTMS stopped for ${conn.rtmsType} ${meetingUuid}`);
      mediaWs.close();
      return;
    }

    mediaObj.reconnectAttempts = 0;

    FileLogger.log(`[Media] [${conn.rtmsType},${meetingUuid},${streamId}] Generating signature for ${mediaType} handshake`);
    const signature = generateRTMSSignature(meetingUuid, streamId, clientId, clientSecret);
   

    const configuredMediaParams = conn.config?.mediaParams || {
      audio: {
        content_type: 2,
        sample_rate: 1,
        channel: 1,
        codec: 1,
        data_opt: 1,
        send_rate: 100
      },
      video: {
        content_type: 3,
        codec: 7,
        data_opt: 3,
        resolution: 2,
        fps: 25
      },
      deskshare: {
        content_type: 3,
        codec: 5,
        resolution: 2,
        fps: 1
      },
      chat: {
        content_type: 5
      },
      transcript: {
        content_type: 5
      }
    };

    // Zoom Phone media is per-channel and the official Phone quickstart sends
    // no media_params; meeting-style mixed-audio options do not apply. Callers
    // can still pass explicit Phone parameters through config.phoneMediaParams.
    const mediaParams = conn.rtmsType === 'phone'
      ? buildMediaParamsForSocket(conn.config?.phoneMediaParams || {}, mediaType)
      : buildMediaParamsForSocket(configuredMediaParams, mediaType);

    if (mediaParams.transcript?.content_type) {
      const language = mediaParams.transcript.language;
      if (mediaParams.transcript.src_language == null && language != null) {
        mediaParams.transcript.src_language = language;
      }
      if (mediaParams.transcript.enable_lid == null && mediaParams.transcript.src_language != null) {
        mediaParams.transcript.enable_lid = true;
      }
      delete mediaParams.transcript.language;
    }

    const handshakeMsg = {
      msg_type: 3, // DATA_HAND_SHAKE_REQ
      protocol_version: conn.protocolVersion || DEFAULT_RTMS_PROTOCOL_VERSION,
      ...buildRtmsEntityPayload(conn.rtmsType, meetingUuid),
      rtms_stream_id: streamId,
      signature,
      media_type: mediaTypeFlag,
      // V1 carried a payload_encryption flag on the data handshake. V2
      // negotiates encryption only in the signaling handshake, so omit it.
      ...((conn.protocolVersion || DEFAULT_RTMS_PROTOCOL_VERSION) < 2 ? { payload_encryption: false } : {}),
      ...(Object.keys(mediaParams).length > 0 ? { media_params: mediaParams } : {})
    };
    FileLogger.log(
      `[Media] [${conn.rtmsType},${meetingUuid},${streamId}] ${mediaType} handshake summary: ${JSON.stringify({
        media_type: mediaTypeFlag,
        media_params: mediaParams
      })}`
    );
    // Store the media configuration in the connection object
    conn.mediaConfig = mergeMediaConfig(conn.mediaConfig, handshakeMsg.media_params, mediaType);

    mediaWs.send(JSON.stringify(handshakeMsg));
    mediaObj.state = 'authenticated';
  });

  mediaWs.on('message', (data) => {
    handleMediaMessage(data, {
      conn,
      mediaWs,
      signalingSocket,
      meetingUuid,
      streamId,
      mediaType,
      emit
    });
  });

  mediaWs.on('close', () => {
    FileLogger.warn(`[Media] [${conn.rtmsType},${meetingUuid},${streamId}] ${mediaType} socket closed`);
    if (mediaObj.socket !== mediaWs) {
      FileLogger.log(`[Media] [${conn.rtmsType},${meetingUuid},${streamId}] Ignoring stale ${mediaType} socket close`);
      return;
    }
    mediaObj.state = 'closed';

    if (!conn.shouldReconnect) {
      FileLogger.log(`[Media] [${conn.rtmsType},${meetingUuid},${streamId}] Not reconnecting — RTMS was stopped.`);
      return;
    }

    if (
      conn.signaling.state === 'ready' &&
      conn.signaling.socket?.readyState === WebSocket.OPEN
    ) {
      const maxAttempts = Number(conn.config?.maxMediaReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS);
      mediaObj.reconnectAttempts = (mediaObj.reconnectAttempts || 0) + 1;
      if (Number.isFinite(maxAttempts) && maxAttempts >= 0 && mediaObj.reconnectAttempts > maxAttempts) {
        FileLogger.error(
          `[Media] [${conn.rtmsType},${meetingUuid},${streamId}] ${mediaType} socket exceeded max reconnect attempts (${maxAttempts}); giving up.`
        );
        return;
      }

      const delayMs = computeReconnectDelayMs(mediaObj.reconnectAttempts, {
        baseMs: Number(conn.config?.mediaReconnectBaseDelayMs) || INITIAL_RECONNECT_DELAY_MS,
        maxMs: Number(conn.config?.mediaReconnectMaxDelayMs) || MAX_RECONNECT_DELAY_MS
      });
      FileLogger.log(
        `[Media] [${conn.rtmsType},${meetingUuid},${streamId}] Reconnecting ${mediaType} in ${delayMs}ms (attempt ${mediaObj.reconnectAttempts}/${maxAttempts})...`
      );
      mediaObj.reconnectTimer = setTimeout(() => {
        mediaObj.reconnectTimer = null;
        if (
          !conn.shouldReconnect ||
          conn.signaling.state !== 'ready' ||
          conn.signaling.socket?.readyState !== WebSocket.OPEN
        ) {
          return;
        }
        connectToMediaWebSocket(
          mediaObj.url,
          meetingUuid,
          streamId,
          conn.signaling.socket,
          conn,
          clientId,
          clientSecret,
          mediaType,
          mediaObj.mediaTypeFlag,
          emit
        );
      }, delayMs);
    } else {
      FileLogger.warn(`[Media] [${conn.rtmsType},${meetingUuid},${streamId}] Signaling not ready. Restarting both sockets...`);
      conn.connect();
    }
  });

  mediaWs.on('error', (err) => {
    FileLogger.error(`[Media] [${conn.rtmsType},${meetingUuid},${streamId}] ${mediaType} socket error: ${err.message}`);
    mediaObj.state = 'error';
  });
}
