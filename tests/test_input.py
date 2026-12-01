import unittest
from types import SimpleNamespace
from unittest.mock import patch

from lsndesk.agent import agent_url
from lsndesk.backends import DesktopBackend, InputBackend
from lsndesk.input import validate_input


class ValidationTests(unittest.TestCase):
    def test_reject_untrusted_events(self):
        for value in (None, [], {'kind': 'shell', 'command': 'id'},
                      {'kind': 'move', 'x': float('nan'), 'y': 0},
                      {'kind': 'move', 'x': True, 'y': 0},
                      {'kind': 'move', 'x': 1.01, 'y': 0},
                      {'kind': 'key', 'code': 'arbitrary', 'down': True},
                      {'kind': 'key', 'code': [], 'down': True},
                      {'kind': 'button', 'button': 0, 'down': 'yes'},
                      {'kind': 'scroll', 'x': 99, 'y': 0}):
            with self.subTest(value=value):
                self.assertIsNone(validate_input(value))
        self.assertEqual(validate_input({'kind': 'move', 'x': 0.5, 'y': 1, 'extra': 'discard'}),
                         {'kind': 'move', 'x': 0.5, 'y': 1.0})

    def test_agent_transport_security(self):
        self.assertEqual(agent_url('http://localhost:8765'), 'ws://localhost:8765/agent')
        self.assertEqual(agent_url('https://example.org'), 'wss://example.org/agent')
        for url in ('http://example.org', 'file:///tmp/test', 'https://user:secret@example.org',
                    'https://example.org/ws', 'https://example.org?secret=x'):
            with self.assertRaises(ValueError):
                agent_url(url)


class FakeBackend(InputBackend):
    name = 'test backend'

    def __init__(self):
        super().__init__()
        self.events = []
        self.finished = False

    async def key(self, code, down):
        self.events.append(('key', code, down))

    async def button(self, code, down):
        self.events.append(('button', code, down))

    async def move(self, x, y):
        self.events.append(('move', x, y))

    async def scroll(self, x, y):
        self.events.append(('scroll', x, y))

    async def close(self):
        await super().close()
        self.finished = True


class BackendTests(unittest.IsolatedAsyncioTestCase):
    async def test_release_only_inputs_injected_by_this_agent(self):
        backend = FakeBackend()
        await backend.event({'kind': 'key', 'code': 'ControlLeft', 'down': True})
        await backend.event({'kind': 'button', 'button': 0, 'down': True})
        await backend.event({'kind': 'key', 'code': 'KeyZ', 'down': False})
        await backend.release()
        self.assertEqual(backend.events, [('key', 'ControlLeft', True), ('button', 0, True),
                                         ('key', 'ControlLeft', False), ('button', 0, False)])
        self.assertEqual(backend.keys, set())
        self.assertEqual(backend.buttons, set())

    async def test_corner_failsafe_still_allows_releases(self):
        calls = []
        api = SimpleNamespace(FAILSAFE=True, PAUSE=0, size=lambda: (1920, 1080))
        def key_up(key, _pause):
            self.assertFalse(api.FAILSAFE)
            calls.append(key)
        api.keyUp = key_up
        with patch.dict('sys.modules', {'pyautogui': api}):
            backend = DesktopBackend()
            backend.keys.add('ShiftLeft')
            await backend.release()
        self.assertEqual(calls, ['shiftleft'])
        self.assertTrue(api.FAILSAFE)
