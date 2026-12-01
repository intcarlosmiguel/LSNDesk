import unittest
from aiohttp import WSServerHandshakeError
import support

class SignalingTests(support.SignalingFixture):
    async def test_consent_signaling_and_disconnect(self):
        host, guest = await self.connect(), await self.connect()
        await host.send_json({'type': 'create'})
        code = (await self.receive(host))['code']
        self.assertEqual(len(code), 12)
        await guest.send_json({'type': 'join', 'code': code})
        self.assertEqual((await self.receive(guest))['type'], 'waiting')
        self.assertEqual((await self.receive(host))['type'], 'request')
        # Unapproved offers must never reach the viewer.
        await host.send_json({'type': 'offer', 'payload': 'blocked'})
        await host.send_json({'type': 'approve'})
        self.assertEqual((await self.receive(host))['type'], 'start')
        self.assertEqual((await self.receive(guest))['type'], 'approved')
        await host.send_json({'type': 'offer', 'payload': {'sdp': 'example'}})
        self.assertEqual((await self.receive(guest))['payload'], {'sdp': 'example'})
        await guest.send_json({'type': 'answer', 'payload': {'sdp': 'answer'}})
        self.assertEqual((await self.receive(host))['type'], 'answer')
        await guest.close()
        self.assertEqual((await self.receive(host))['type'], 'peer-left')
        await host.close()

    async def test_invalid_code_and_origin(self):
        with self.assertRaises(WSServerHandshakeError):
            await self.client.ws_connect('/ws', headers={'Origin': 'https://untrusted.example'})
        guest = await self.connect()
        await guest.send_json({'type': 'join', 'code': 'invalid'})
        self.assertEqual((await self.receive(guest))['type'], 'error')
        await guest.close()

    async def test_rejection_and_host_cleanup(self):
        host, guest = await self.connect(), await self.connect()
        await host.send_json({'type': 'create'})
        code = (await self.receive(host))['code']
        await guest.send_json({'type': 'join', 'code': code})
        await self.receive(guest)
        await self.receive(host)
        await host.send_json({'type': 'reject'})
        self.assertEqual((await self.receive(guest))['type'], 'rejected')
        self.assertEqual((await self.receive(host))['type'], 'peer-left')
        await host.close()
        other = await self.connect()
        await other.send_json({'type': 'join', 'code': code})
        self.assertEqual((await self.receive(other))['type'], 'error')
        await other.close()

    async def test_static_app(self):
        response = await self.client.get('/')
        self.assertEqual(response.status, 200)
        self.assertIn('LSNDesk', await response.text())
        self.assertIn("frame-ancestors 'none'", response.headers['Content-Security-Policy'])
        self.assertEqual((await self.client.get('/static/app.js')).status, 200)


if __name__ == '__main__':
    unittest.main()
