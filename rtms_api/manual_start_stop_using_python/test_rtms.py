import asyncio
import json
import unittest
from unittest.mock import patch

import rtms


class SignalingTests(unittest.IsolatedAsyncioTestCase):
    async def test_keepalive_is_answered_while_media_is_open(self):
        media_started = asyncio.Event()
        media_closed = asyncio.Event()
        messages = []

        class SignalingSocket:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                pass

            def __aiter__(self):
                self.index = 0
                return self

            async def __anext__(self):
                self.index += 1
                if self.index == 1:
                    return json.dumps({'msg_type': 2, 'status_code': 0,
                                       'media_server': {'server_urls': {'transcript': 'wss://media'}}})
                if self.index == 2:
                    await media_started.wait()
                    return json.dumps({'msg_type': 12, 'timestamp': 42})
                raise StopAsyncIteration

            async def send(self, message):
                messages.append(json.loads(message))

        async def media(*args):
            media_started.set()
            try:
                await asyncio.Event().wait()
            finally:
                media_closed.set()

        with patch.object(rtms.websockets, 'connect', return_value=SignalingSocket()), \
             patch.object(rtms, 'generate_signature', return_value='signature'), \
             patch.object(rtms, 'connect_to_media_websocket', side_effect=media):
            await asyncio.wait_for(rtms.connect_to_signaling_websocket('meeting', 'stream', 'wss://signal'), 1)

        self.assertIn({'msg_type': 13, 'timestamp': 42}, messages)
        self.assertTrue(media_closed.is_set())
