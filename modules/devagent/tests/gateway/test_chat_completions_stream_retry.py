"""A keyed Chat Completions stream retry reattaches to its one admitted turn."""
import asyncio
import json

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from tests.waiting import async_wait_until


async def _read_line(response):
    return (await response.content.readline()).decode()


@pytest.mark.asyncio
async def test_disconnected_keyed_stream_retry_observes_the_same_turn(api, owner, monkeypatch):
    import gateway.platforms.api_server as api_server
    monkeypatch.setattr(api_server, 'CHAT_COMPLETIONS_SSE_KEEPALIVE_SECONDS', 0.05)
    calls, release = [], asyncio.Event()

    async def handle(event):
        from gateway.session_results import execution_result
        calls.append(event.text)
        await release.wait()
        execution_result.get()['result'] = {'final_response': 'answer after reconnect', 'messages': []}
        return 'answer after reconnect'

    owner.runner._handle_message = handle
    app = web.Application()
    app.router.add_post('/v1/chat/completions', api._handle_chat_completions)
    body = {'model': 'mock-model', 'messages': [{'role': 'user', 'content': 'stream once'}], 'stream': True}
    headers = {'Idempotency-Key': 'chat-stream-retry'}
    async with TestClient(TestServer(app)) as client:
        first = await client.post('/v1/chat/completions', json=body, headers=headers)
        assert first.status == 200
        line = await _read_line(first)
        assert line.startswith('data: ')
        completion_id = json.loads(line[6:])['id']
        await async_wait_until(lambda: calls == ['stream once'], timeout=5,
                               what='the admitted turn to start executing')
        first.close()
        await async_wait_until(
            lambda: api._run_statuses.get(completion_id, {}).get('status') == 'cancelled',
            timeout=5, what='the server to observe the disconnected stream')

        retry = await client.post('/v1/chat/completions', json=body, headers=headers)
        assert retry.status == 200
        streamed = asyncio.create_task(retry.text())
        await asyncio.sleep(0)
        release.set()
        text = await streamed

    assert 'answer after reconnect' in text
    assert 'data: [DONE]' in text
    assert calls == ['stream once']
