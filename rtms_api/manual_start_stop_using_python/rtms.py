import os
import json
import asyncio
import websockets
import requests
import hmac
import hashlib
import time
from flask import Flask, request, jsonify
from dotenv import load_dotenv
import threading
import signal
import sys


def select_websocket_url(value):
    """RTMS V2 can return several comma-separated URLs (for example
    wss://host/ws,srt://host:port). WebSocket connections use the ws/wss one."""
    if not isinstance(value, str):
        return None
    for url in value.split(','):
        url = url.strip()
        if url.startswith('wss://') or url.startswith('ws://'):
            return url
    return None


def get_media_server_url(server_urls, media_type):
    """media_server.server_urls is usually keyed by media type; V2 may return
    one comma-separated string that serves every media type."""
    if isinstance(server_urls, str):
        return server_urls
    return server_urls.get(media_type) if isinstance(server_urls, dict) else None

# Load environment variables from .env
load_dotenv()

app = Flask(__name__)
stream_lock_guard = threading.Lock()
signaling_handshakes_in_flight = set()
active_signaling_sockets = {}
shutdown_started = False
duplicate_signal_retry_counts = {}
MAX_DUPLICATE_SIGNAL_RETRIES = int(os.getenv("MAX_DUPLICATE_SIGNAL_RETRIES", "3"))

# Webhook endpoint configuration
WEBHOOK_PATH = os.getenv("WEBHOOK_PATH", "/webhook")
ZOOM_SECRET_TOKEN = os.getenv("ZOOM_SECRET_TOKEN")

# Step 1: Webhook Receiver - Listen for meeting events
@app.route(WEBHOOK_PATH, methods=['POST'])
def webhook():
    raw_body = request.get_data(cache=True)
    data = request.get_json()
    event = data.get('event')
    payload = data.get('payload')
    
    print(f'Webhook received: {event}')
    print(f'Payload: {json.dumps(payload, indent=2)}')

    if event == 'endpoint.url_validation':
        plain_token = _normalize_plain_token(payload.get('plainToken'))
        if not plain_token:
            return jsonify({'error': 'invalid_plain_token'}), 400
        encrypted_token = hmac.new(
            ZOOM_SECRET_TOKEN.encode(), plain_token.encode(), hashlib.sha256
        ).hexdigest()
        return jsonify({'plainToken': plain_token, 'encryptedToken': encrypted_token})

    if not verify_zoom_webhook(raw_body):
        return jsonify({'error': 'invalid_zoom_webhook'}), 500 if not ZOOM_SECRET_TOKEN else 401

    # Step 2a: Listen to meeting started event
    if event == 'meeting.started':
        print('Meeting started, initiating RTMS...')
        meeting_object = payload.get('object', {})
        meeting_id = meeting_object.get('id')
        meeting_uuid = meeting_object.get('uuid')
        
        try:
            # Step 2b: Get access token
            access_token = generate_access_token()
            
            # Step 2c: Make API call to start RTMS
            start_rtms(meeting_id, access_token)
            
            print(f'RTMS started for meeting {meeting_id}')
            
            # Schedule automatic RTMS stop after 60 seconds
            schedule_rtms_stop(meeting_id, access_token)
        except Exception as error:
            print(f'Error starting RTMS: {error}')

    # Step 3: RTMS started event
    if event == 'meeting.rtms_started':
        print('Starting RTMS connection...')
        meeting_uuid = payload.get('meeting_uuid')
        rtms_stream_id = payload.get('rtms_stream_id')
        server_urls = payload.get('server_urls')
        with stream_lock_guard:
            if rtms_stream_id in signaling_handshakes_in_flight:
                print(f'Duplicate signaling handshake blocked for stream {rtms_stream_id}')
                return jsonify({'status': 'duplicate_ignored'}), 200
            signaling_handshakes_in_flight.add(rtms_stream_id)
        asyncio.run(connect_to_signaling_websocket(meeting_uuid, rtms_stream_id, server_urls))

    # When meeting RTMS stops, log the stop event
    if event == 'meeting.rtms_stopped':
        meeting_uuid = payload.get('meeting_uuid')
        print(f'Meeting {meeting_uuid} stopped')
        # Open WebSocket connections will close naturally

    return jsonify({'status': 'success'}), 200

def _normalize_plain_token(token):
    """Zoom endpoint.url_validation tokens: 8-256 printable ASCII, no spaces."""
    if not isinstance(token, str) or not 8 <= len(token) <= 256:
        return None
    if any(not ('!' <= ch <= '~') for ch in token):
        return None
    return token

def verify_zoom_webhook(raw_body):
    signature = request.headers.get('x-zm-signature')
    timestamp = request.headers.get('x-zm-request-timestamp')
    if not ZOOM_SECRET_TOKEN or not signature or not timestamp:
        return False
    try:
        timestamp_seconds = int(timestamp)
        tolerance = int(os.getenv('WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS', '300'))
    except ValueError:
        return False
    if tolerance > 0 and abs(int(time.time()) - timestamp_seconds) > tolerance:
        return False
    message = b'v0:' + timestamp.encode() + b':' + raw_body
    expected = 'v0=' + hmac.new(ZOOM_SECRET_TOKEN.encode(), message, hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature, expected)

# Step 4: Generate Signature for authentication handshake
def generate_signature(meeting_uuid, stream_id):
    client_id = os.getenv('ZOOM_CLIENT_ID')
    client_secret = os.getenv('ZOOM_CLIENT_SECRET')
    
    if not client_id or not client_secret:
        raise Exception('ZOOM_CLIENT_ID and ZOOM_CLIENT_SECRET must be set in environment variables')
    
    message = f"{client_id},{meeting_uuid},{stream_id}"
    signature = hmac.new(
        client_secret.encode('utf-8'),
        message.encode('utf-8'),
        hashlib.sha256
    ).hexdigest()
    return signature

# Helper function: Generate access token from environment variable
def generate_access_token():
    access_token = os.getenv('access_token')
    if not access_token:
        raise Exception('access_token not found in environment variables')
    print('Using access token from environment variables')
    return access_token


def build_rtms_settings():
    settings = {
        'client_id': os.getenv('ZOOM_CLIENT_ID')
    }
    participant_user_id = os.getenv('RTMS_PARTICIPANT_USER_ID')
    if participant_user_id:
        settings['participant_user_id'] = participant_user_id
    return settings

# Helper function: Manually start RTMS using Zoom API
def start_rtms(meeting_id, access_token):
    try:
        url = f"https://api.zoom.us/v2/live_meetings/{meeting_id}/rtms_app/status"
        headers = {
            'Content-Type': 'application/json',
            'Authorization': f'Bearer {access_token}'
        }
        data = {
            'action': 'start',
            'settings': build_rtms_settings()
        }
        
        response = requests.patch(url, json=data, headers=headers)
        
        # Better error handling
        if response.status_code != 200:
            print(f'API Error: Status {response.status_code}')
            print(f'Response: {response.text}')
            raise Exception(f'API call failed with status {response.status_code}')
        
        try:
            result = response.json()
            print(f'RTMS start response: {result}')
            return result
        except json.JSONDecodeError:
            print(f'Invalid JSON response: {response.text}')
            raise Exception('Invalid JSON response from API')
            
    except requests.exceptions.RequestException as error:
        print(f'Error starting RTMS via API: {error}')
        raise error

# Step 5: WebSocket 1 - Connect to Signaling WebSocket
async def connect_to_signaling_websocket(meeting_uuid, stream_id, server_urls):
    print(f'Connecting to signaling WebSocket: {server_urls}')
    media_task = None
    signaling_ws = None

    try:
        # Disable SSL certificate verification for development
        import ssl
        ssl_context = ssl.create_default_context()
        ssl_context.check_hostname = False
        ssl_context.verify_mode = ssl.CERT_NONE
        
        # RTMS V2 server_urls can list wss:// and srt:// entries; signaling uses wss://.
        signaling_url = select_websocket_url(server_urls)
        if not signaling_url:
            print(f'No WebSocket signaling URL in server_urls: {server_urls}')
            return

        async with websockets.connect(signaling_url, ssl=ssl_context) as signaling_ws:
            with stream_lock_guard:
                existing_socket = active_signaling_sockets.get(stream_id)
                if existing_socket is not None and existing_socket is not signaling_ws:
                    print(f'Closing stale signaling socket for stream {stream_id}')
                    await signaling_ws.close()
                    return
                active_signaling_sockets[stream_id] = signaling_ws
            print('Signaling WebSocket opened')
            
            # Send handshake
            handshake_message = {
                'msg_type': 1,  # HANDSHAKE_REQUEST
                'protocol_version': 2,  # RTMS protocol V2; must match the data handshake
                'meeting_uuid': meeting_uuid,
                'rtms_stream_id': stream_id,
                'signature': generate_signature(meeting_uuid, stream_id),
                'buffer_data': False
            }
            await signaling_ws.send(json.dumps(handshake_message))
            
            # Handle incoming signaling messages
            async for message in signaling_ws:
                with stream_lock_guard:
                    if active_signaling_sockets.get(stream_id) is not signaling_ws:
                        print(f'Ignoring stale signaling message for stream {stream_id}')
                        continue
                msg = json.loads(message)
                print(f'Signaling message: {msg}')
                is_duplicate_signal_request = 'duplicate signal request' in str(msg.get('reason', '')).lower()

                # If handshake is successful, proceed to media connection
                if msg.get('msg_type') == 2 and msg.get('status_code') == 0:
                    with stream_lock_guard:
                        duplicate_signal_retry_counts[stream_id] = 0
                    media_url = get_media_server_url(msg.get('media_server', {}).get('server_urls'), 'transcript')
                    if media_task is None or media_task.done():
                        media_task = asyncio.create_task(
                            connect_to_media_websocket(media_url, meeting_uuid, stream_id, signaling_ws)
                        )

                if msg.get('msg_type') == 2 and is_duplicate_signal_request:
                    with stream_lock_guard:
                        retry_count = duplicate_signal_retry_counts.get(stream_id, 0)
                    if retry_count < MAX_DUPLICATE_SIGNAL_RETRIES:
                        delay = 1.5 * (2 ** retry_count)
                        with stream_lock_guard:
                            duplicate_signal_retry_counts[stream_id] = retry_count + 1
                        print(f'Duplicate signal request for stream {stream_id} (status {msg.get("status_code")}), retrying in {delay:.1f}s')
                        await signaling_ws.close()
                        await asyncio.sleep(delay)
                        with stream_lock_guard:
                            if active_signaling_sockets.get(stream_id) is None:
                                signaling_handshakes_in_flight.discard(stream_id)
                        with stream_lock_guard:
                            if stream_id not in signaling_handshakes_in_flight:
                                signaling_handshakes_in_flight.add(stream_id)
                        await connect_to_signaling_websocket(meeting_uuid, stream_id, server_urls)
                    else:
                        print(f'Duplicate signal retries exhausted for stream {stream_id}')
                    return

                # If keep-alive request is received, respond with ACK
                if msg.get('msg_type') == 12:
                    ack_message = {
                        'msg_type': 13,
                        'timestamp': msg.get('timestamp')
                    }
                    await signaling_ws.send(json.dumps(ack_message))
                    
    except Exception as error:
        print(f'Signaling WebSocket error: {error}')
    finally:
        if media_task is not None:
            media_task.cancel()
            await asyncio.gather(media_task, return_exceptions=True)
        with stream_lock_guard:
            if active_signaling_sockets.get(stream_id) is signaling_ws:
                active_signaling_sockets.pop(stream_id, None)
            signaling_handshakes_in_flight.discard(stream_id)
        print('Signaling WebSocket closed')

# Step 6: WebSocket 2 - Connect to Media WebSocket
async def connect_to_media_websocket(media_url, meeting_uuid, stream_id, signaling_socket):
    print(f'Connecting to media WebSocket: {media_url}')
    
    try:
        # Disable SSL certificate verification for development
        import ssl
        ssl_context = ssl.create_default_context()
        ssl_context.check_hostname = False
        ssl_context.verify_mode = ssl.CERT_NONE
        
        ws_media_url = select_websocket_url(media_url)
        if not ws_media_url:
            print(f'No WebSocket media URL in: {media_url}')
            return

        async with websockets.connect(ws_media_url, ssl=ssl_context) as media_ws:
            print('Media WebSocket opened')
            
            # Send media handshake
            media_handshake = {
                'msg_type': 3,  # MEDIA_HANDSHAKE_REQUEST
                'protocol_version': 2,
                'sequence': 0,
                'meeting_uuid': meeting_uuid,
                'rtms_stream_id': stream_id,
                'signature': generate_signature(meeting_uuid, stream_id),
                'media_type': 8  # Request transcript stream
            }
            await media_ws.send(json.dumps(media_handshake))
            
            # Handle incoming media messages
            async for message in media_ws:
                msg = json.loads(message)
                print(f'Media message received: {msg}')

                # Respond to keep-alive request from media server
                if msg.get('msg_type') == 12:
                    print('Responding to media keep-alive')
                    ack_message = {
                        'msg_type': 13,
                        'timestamp': msg.get('timestamp')
                    }
                    await media_ws.send(json.dumps(ack_message))

                # If media handshake is successful, notify signaling server that client is ready
                if msg.get('msg_type') == 4 and msg.get('status_code') == 0:
                    print('Media handshake successful, sending CLIENT_READY_ACK')
                    ready_message = {
                        'msg_type': 7,
                        'rtms_stream_id': stream_id
                    }
                    await signaling_socket.send(json.dumps(ready_message))

                # Log incoming transcript data
                if msg.get('msg_type') == 5:
                    print(f'Transcript: {msg}')
                    
    except Exception as error:
        print(f'Media WebSocket error: {error}')
    finally:
        print('Media WebSocket closed')

# Step 7: Stop RTMS using Zoom API
def stop_rtms(meeting_id, access_token):
    try:
        url = f"https://api.zoom.us/v2/live_meetings/{meeting_id}/rtms_app/status"
        headers = {
            'Content-Type': 'application/json',
            'Authorization': f'Bearer {access_token}'
        }
        data = {
            'action': 'stop',
            'settings': build_rtms_settings()
        }
        
        response = requests.patch(url, json=data, headers=headers)
        response.raise_for_status()
        
        print(f'RTMS stop response: {response.json()}')
        return response.json()
    except requests.exceptions.RequestException as error:
        print(f'Error stopping RTMS via API: {error}')
        raise error

# Helper function: Schedule RTMS stop after 10 seconds
def schedule_rtms_stop(meeting_id, access_token):
    print(f'Scheduling RTMS stop for meeting {meeting_id} in 10 seconds...')
    
    def stop_after_delay():
        import threading
        import time
        
        def delayed_stop():
            time.sleep(10)  # 10 seconds delay
            try:
                print(f'Stopping RTMS for meeting {meeting_id}...')
                stop_rtms(meeting_id, access_token)
                print(f'RTMS stopped successfully for meeting {meeting_id}')
            except Exception as error:
                print(f'Failed to stop RTMS for meeting {meeting_id}: {error}')
        
        thread = threading.Thread(target=delayed_stop)
        thread.daemon = True
        thread.start()
    
    stop_after_delay()

def shutdown(signal_number, _frame):
    global shutdown_started
    if shutdown_started:
        return
    shutdown_started = True
    print(f"Received {signal.Signals(signal_number).name}; closing signaling sockets")
    for socket in list(active_signaling_sockets.values()):
        transport = getattr(socket, "transport", None)
        if transport:
            transport.close()
    active_signaling_sockets.clear()
    sys.exit(0)


# Step 8: Start Flask server on port 3000
if __name__ == '__main__':
    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)
    print('Server running on port 3000')
    app.run(host='0.0.0.0', port=3000, debug=True, use_reloader=False)
