"""Native input backends. Nothing is initialized on import."""
import asyncio
import secrets
from contextlib import suppress

from .input import KEYS


class InputBackend:
    def __init__(self):
        self.keys = set()
        self.buttons = set()

    async def event(self, event):
        kind = event['kind']
        if kind == 'key':
            code, down = event['code'], event['down']
            if down and code in self.keys:
                return  # OS handles repetition while held.
            if not down and code not in self.keys:
                return
            # Track before injection so cleanup also covers partial failures.
            if down:
                self.keys.add(code)
            await self.key(code, down)
            if not down:
                self.keys.discard(code)
        elif kind == 'button':
            button, down = event['button'], event['down']
            if not down and button not in self.buttons:
                return
            if down:
                self.buttons.add(button)
            await self.button(button, down)
            if not down:
                self.buttons.discard(button)
        elif kind == 'move':
            await self.move(event['x'], event['y'])
        elif kind == 'scroll':
            await self.scroll(event['x'], event['y'])
        elif kind == 'release':
            await self.release()

    async def release(self):
        for code in list(self.keys):
            await self.key(code, False)
            self.keys.discard(code)
        for button in list(self.buttons):
            await self.button(button, False)
            self.buttons.discard(button)

    async def close(self):
        await self.release()


class DesktopBackend(InputBackend):
    """Windows and X11 primary display. No Wayland fallback through XWayland."""
    def __init__(self):
        super().__init__()
        import pyautogui
        self.api = pyautogui
        self.api.PAUSE = 0
        self.width, self.height = self.api.size()
        self.name = f'Windows/X11 · monitor principal {self.width}×{self.height}'

    async def key(self, code, down):
        # Key/button releases must work even after the corner failsafe fired.
        (self.api.keyDown if down else self.api.keyUp)(KEYS[code][0], _pause=False)

    async def button(self, button, down):
        # pyautogui keyUp/mouseUp check failsafe too; release() below bypasses it
        # only for releasing tracked inputs, never for injecting new presses.
        (self.api.mouseDown if down else self.api.mouseUp)(button=['left', 'middle', 'right'][button], _pause=False)

    async def move(self, x, y):
        self.api.moveTo(round(x * (self.width - 1)), round(y * (self.height - 1)), _pause=False)

    async def scroll(self, x, y):
        if y:
            self.api.scroll(-y, _pause=False)
        if x:
            self.api.hscroll(x, _pause=False)

    async def release(self):
        failsafe = self.api.FAILSAFE
        self.api.FAILSAFE = False
        try:
            await super().release()
        finally:
            self.api.FAILSAFE = failsafe


class PortalBackend(InputBackend):
    """Wayland input via the user-authorized RemoteDesktop portal, no root."""
    BUS = 'org.freedesktop.portal.Desktop'
    PATH = '/org/freedesktop/portal/desktop'
    REMOTE = 'org.freedesktop.portal.RemoteDesktop'

    async def start(self):
        from dbus_next import Message, MessageType, Variant
        from dbus_next.aio import MessageBus
        self.Message, self.MessageType, self.Variant = Message, MessageType, Variant
        self.bus = await MessageBus().connect()
        self.session = None
        self.responses = {}
        self.closed = asyncio.Event()
        self.bus.add_message_handler(self._message)
        try:
            await self._call('org.freedesktop.DBus', '/org/freedesktop/DBus',
                             'org.freedesktop.DBus', 'AddMatch', 's',
                             ["type='signal',sender='org.freedesktop.portal.Desktop'"])
            result = await self.request(self.REMOTE, 'CreateSession', [], '', {
                'session_handle_token': Variant('s', 'lsndesk_' + secrets.token_hex(8)),
            })
            self.session = result['session_handle'].value
            await self.request(self.REMOTE, 'SelectDevices', [self.session], 'o', {'types': Variant('u', 3)})
            await self.request('org.freedesktop.portal.ScreenCast', 'SelectSources', [self.session], 'o', {
                'types': Variant('u', 1), 'multiple': Variant('b', False),
            })
            result = await self.request(self.REMOTE, 'Start', [self.session, ''], 'os', {})
            if result.get('devices') is None or result['devices'].value & 3 != 3:
                raise RuntimeError('O portal não autorizou mouse e teclado.')
            streams = result.get('streams')
            if streams is None or len(streams.value) != 1:
                raise RuntimeError('Selecione exatamente um monitor no portal.')
            self.node, props = streams.value[0]
            size = props.get('logical_size') or props.get('size')
            if size is None or len(size.value) != 2 or min(size.value) <= 0:
                raise RuntimeError('O portal não informou o tamanho do monitor.')
            self.width, self.height = size.value
            self.name = f'Wayland / RemoteDesktop · monitor autorizado {self.width}×{self.height}'
            return self
        except BaseException:
            await self.close()
            raise

    def _message(self, message):
        if message.message_type != self.MessageType.SIGNAL:
            return
        if message.interface == 'org.freedesktop.portal.Request' and message.member == 'Response':
            future = self.responses.get(message.path)
            if future is not None and not future.done():
                future.set_result(message.body)
        if message.interface == 'org.freedesktop.portal.Session' and message.member == 'Closed' and message.path == self.session:
            self.closed.set()

    async def _call(self, destination, path, interface, member, signature, body):
        reply = await asyncio.wait_for(self.bus.call(self.Message(
            destination=destination, path=path, interface=interface,
            member=member, signature=signature, body=body)), 10)
        if reply.message_type == self.MessageType.ERROR:
            raise RuntimeError(f'Portal: {reply.error_name}: {reply.body}')
        return reply.body

    async def request(self, interface, member, args, signature, options):
        token = 'lsndesk_' + secrets.token_hex(8)
        path = '/org/freedesktop/portal/desktop/request/' + self.bus.unique_name[1:].replace('.', '_') + '/' + token
        future = asyncio.get_running_loop().create_future()
        self.responses[path] = future
        try:
            await self._call(self.BUS, self.PATH, interface, member, signature + 'a{sv}',
                             args + [{**options, 'handle_token': self.Variant('s', token)}])
            status, result = await asyncio.wait_for(future, 120)
            if status != 0:
                raise RuntimeError('Permissão do portal cancelada ou recusada.')
            return result
        finally:
            self.responses.pop(path, None)

    async def notify(self, member, signature, args):
        if self.closed.is_set():
            raise RuntimeError('A autorização do portal foi encerrada.')
        await self._call(self.BUS, self.PATH, self.REMOTE, member, 'oa{sv}' + signature,
                         [self.session, {}] + args)

    async def key(self, code, down):
        await self.notify('NotifyKeyboardKeycode', 'iu', [KEYS[code][1], int(down)])

    async def button(self, button, down):
        await self.notify('NotifyPointerButton', 'iu', [[272, 274, 273][button], int(down)])

    async def move(self, x, y):
        await self.notify('NotifyPointerMotionAbsolute', 'udd', [self.node, x * (self.width - 1), y * (self.height - 1)])

    async def scroll(self, x, y):
        if y:
            await self.notify('NotifyPointerAxisDiscrete', 'ui', [0, y])
        if x:
            await self.notify('NotifyPointerAxisDiscrete', 'ui', [1, x])

    async def close(self):
        if getattr(self, 'session', None):
            with suppress(Exception):
                await self.release()
            with suppress(Exception):
                await self._call(self.BUS, self.session, 'org.freedesktop.portal.Session', 'Close', '', [])
        if getattr(self, 'bus', None):
            self.bus.disconnect()
