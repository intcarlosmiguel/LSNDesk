import asyncio
import unittest
from aiohttp.test_utils import TestClient, TestServer
from lsndesk.server import create_app

class SignalingFixture(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = TestClient(TestServer(create_app()))
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()
        self.origin = str(self.client.make_url('/')).rstrip('/')

    async def asyncTearDown(self):
        await self.client.close()

    async def connect(self):
        return await self.client.ws_connect('/ws', headers={'Origin': self.origin})

    async def receive(self, socket):
        return await asyncio.wait_for(socket.receive_json(), 2)

