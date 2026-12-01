import asyncio
from types import SimpleNamespace

from aiohttp import WSServerHandshakeError

from lsndesk.agent import run_agent
from test_input import FakeBackend
import support


class ControlTests(support.SignalingFixture):
    async def setup_room(self):
        host, guest = await self.connect(), await self.connect()
        await host.send_json({'type': 'create'})
        created = await self.receive(host)
        await guest.send_json({'type': 'join', 'code': created['code']})
        self.assertEqual((await self.receive(host))['type'], 'request')
        self.assertEqual((await self.receive(guest))['type'], 'waiting')
        return host, guest, created

    async def pair_agent(self, created):
        agent = await self.client.ws_connect('/agent')
        await agent.send_json({'code': created['code'], 'token': created['agentToken']})
        self.assertEqual((await self.receive(agent))['type'], 'authenticated')
        await agent.send_json({'type': 'ready', 'backend': 'test'})
        return agent

    async def test_control_consent_validation_and_revocation(self):
        host, guest, created = await self.setup_room()
        agent = await self.pair_agent(created)
        self.assertTrue((await self.receive(host))['ready'])
        self.assertTrue((await self.receive(guest))['ready'])
        # Even a paired agent must not accept input before screen approval.
        await guest.send_json({'type': 'input', 'payload': {'kind': 'key', 'code': 'KeyA', 'down': True}})
        await host.send_json({'type': 'control', 'payload': {'enabled': True, 'monitor': True}})
        self.assertFalse((await self.receive(agent))['enabled'])
        await host.send_json({'type': 'approve'})
        self.assertEqual((await self.receive(host))['type'], 'start')
        self.assertEqual((await self.receive(guest))['type'], 'approved')
        self.assertEqual((await self.receive(guest))['type'], 'agent-status')
        await guest.send_json({'type': 'control-request'})
        self.assertEqual((await self.receive(host))['type'], 'control-request')
        # A guest cannot grant control; approval without monitor confirmation fails.
        await guest.send_json({'type': 'control', 'payload': {'enabled': True, 'monitor': True}})
        await host.send_json({'type': 'control', 'payload': {'enabled': True}})
        self.assertFalse((await self.receive(agent))['enabled'])
        await host.send_json({'type': 'control', 'payload': {'enabled': True, 'monitor': True}})
        self.assertTrue((await self.receive(agent))['enabled'])
        self.assertTrue((await self.receive(host))['enabled'])
        self.assertTrue((await self.receive(guest))['enabled'])
        await guest.send_json({'type': 'input', 'payload': {'kind': 'move', 'x': -1, 'y': 0}})
        valid = {'kind': 'key', 'code': 'KeyA', 'down': True}
        await guest.send_json({'type': 'input', 'payload': valid})
        self.assertEqual((await self.receive(agent)), {'type': 'input', 'payload': valid})
        await host.send_json({'type': 'control', 'payload': {'enabled': False}})
        self.assertFalse((await self.receive(agent))['enabled'])
        self.assertFalse((await self.receive(host))['enabled'])
        self.assertFalse((await self.receive(guest))['enabled'])
        # Revoked events do not queue for the next authorization.
        await guest.send_json({'type': 'input', 'payload': valid})
        await host.send_json({'type': 'control', 'payload': {'enabled': True, 'monitor': True}})
        self.assertEqual((await self.receive(agent)), {'type': 'control', 'enabled': True})
        await self.receive(host)
        await self.receive(guest)
        await guest.close()
        self.assertFalse((await self.receive(agent))['enabled'])
        self.assertFalse((await self.receive(host))['enabled'])
        self.assertEqual((await self.receive(host))['type'], 'peer-left')
        await agent.close()
        await host.close()

    async def test_control_denial_notifies_visitor(self):
        host, guest, _ = await self.setup_room()
        await host.send_json({'type': 'approve'})
        await self.receive(host)
        await self.receive(guest)
        await guest.send_json({'type': 'control-request'})
        self.assertEqual((await self.receive(host))['type'], 'control-request')
        await guest.send_json({'type': 'control-reject'})  # Visitors cannot answer their own request.
        await host.send_json({'type': 'control-reject'})
        self.assertEqual((await self.receive(guest))['type'], 'control-rejected')
        await guest.close()
        await host.close()

    async def test_agent_authentication_and_browser_rejection(self):
        host, guest, created = await self.setup_room()
        with self.assertRaises(WSServerHandshakeError):
            await self.client.ws_connect('/agent', headers={'Origin': self.origin})
        agent = await self.client.ws_connect('/agent')
        await agent.send_json({'code': created['code'], 'token': 'wrong'})
        self.assertEqual((await self.receive(agent))['type'], 'error')
        await agent.close()
        await guest.close()
        await host.close()

    async def test_native_agent_disconnect_releases_held_keys(self):
        host, guest, created = await self.setup_room()
        backend = FakeBackend()
        async def factory():
            return backend
        args = SimpleNamespace(server=self.origin, code=created['code'], ca=None)
        task = asyncio.create_task(run_agent(args, created['agentToken'], factory))
        self.addAsyncCleanup(self.cancel_task, task)
        await self.receive(host)
        await self.receive(guest)
        await host.send_json({'type': 'approve'})
        await self.receive(host)
        await self.receive(guest)
        await self.receive(guest)
        await host.send_json({'type': 'control', 'payload': {'enabled': True, 'monitor': True}})
        await self.receive(host)
        await self.receive(guest)
        await guest.send_json({'type': 'input', 'payload': {'kind': 'key', 'code': 'ShiftLeft', 'down': True}})
        for _ in range(100):
            if backend.keys:
                break
            await asyncio.sleep(.01)
        self.assertEqual(backend.keys, {'ShiftLeft'})
        task.cancel()
        await self.cancel_task(task)
        self.assertTrue(backend.finished)
        self.assertFalse(backend.keys)
        self.assertIn(('key', 'ShiftLeft', False), backend.events)
        await guest.close()
        await host.close()

    async def cancel_task(self, task):
        if not task.done():
            task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
