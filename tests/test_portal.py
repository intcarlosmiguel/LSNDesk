"""Portal protocol tests: no connection to the real session bus or desktop."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch
try:
    from dbus_next import MessageType, Variant
except ImportError:
    MessageType = Variant = None

from lsndesk.backends import PortalBackend


class FakeBus:
    unique_name = ':1.42'
    devices = 3

    def __init__(self):
        self.calls = []
        self.disconnected = False

    async def connect(self):
        return self

    def add_message_handler(self, callback):
        self.handler = callback

    async def call(self, message):
        self.calls.append(message)
        body = []
        if message.member in ('CreateSession', 'SelectDevices', 'SelectSources', 'Start'):
            token = message.body[-1]['handle_token'].value
            path = '/org/freedesktop/portal/desktop/request/1_42/' + token
            result = {}
            if message.member == 'CreateSession':
                result['session_handle'] = Variant('s', '/org/freedesktop/portal/desktop/session/1_42/test')
            if message.member == 'Start':
                result = {'devices': Variant('u', self.devices),
                          'streams': Variant('a(ua{sv})', [[7, {'size': Variant('(ii)', [1920, 1080])}]])}
            # Emit before the method reply to exercise the request-response race.
            self.handler(SimpleNamespace(message_type=MessageType.SIGNAL, path=path,
                interface='org.freedesktop.portal.Request', member='Response', body=[0, result]))
            body = [path]
        return SimpleNamespace(message_type=MessageType.METHOD_RETURN, body=body)

    def disconnect(self):
        self.disconnected = True


@unittest.skipIf(Variant is None, 'Install .[agent] to validate the Wayland D-Bus protocol')
class PortalTests(unittest.IsolatedAsyncioTestCase):
    async def test_lifecycle_coordinates_buttons_and_keycodes(self):
        bus = FakeBus()
        with patch('dbus_next.aio.MessageBus', return_value=bus):
            backend = await PortalBackend().start()
        self.assertEqual((backend.width, backend.height), (1920, 1080))
        self.assertEqual([m.member for m in bus.calls][:5],
                         ['AddMatch', 'CreateSession', 'SelectDevices', 'SelectSources', 'Start'])
        await backend.event({'kind': 'move', 'x': 1.0, 'y': 0.5})
        self.assertEqual(bus.calls[-1].body[-3:], [7, 1919.0, 539.5])
        await backend.event({'kind': 'key', 'code': 'KeyA', 'down': True})
        self.assertEqual(bus.calls[-1].body[-2:], [30, 1])
        await backend.event({'kind': 'button', 'button': 2, 'down': True})
        self.assertEqual(bus.calls[-1].body[-2:], [273, 1])
        await backend.event({'kind': 'scroll', 'x': -1, 'y': 2})
        self.assertEqual(bus.calls[-1].body[-2:], [1, -1])
        await backend.close()
        self.assertFalse(backend.keys)
        self.assertFalse(backend.buttons)
        self.assertEqual(bus.calls[-1].member, 'Close')
        self.assertTrue(bus.disconnected)

    async def test_partial_permission_is_rejected_and_session_closed(self):
        bus = FakeBus(); bus.devices = 2
        with patch('dbus_next.aio.MessageBus', return_value=bus):
            with self.assertRaisesRegex(RuntimeError, 'não autorizou'):
                await PortalBackend().start()
        self.assertTrue(bus.disconnected)
        self.assertEqual(bus.calls[-1].member, 'Close')
