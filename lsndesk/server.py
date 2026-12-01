"""Servidor de sinalização. O vídeo trafega diretamente por WebRTC."""
import argparse
import asyncio
import json
import secrets
import ssl
import time
from pathlib import Path

from aiohttp import web, WSMsgType

from .input import validate_input

STATIC = Path(__file__).parent / "static"


def create_app():
    app = web.Application(client_max_size=128 * 1024)
    rooms = {}
    lock = asyncio.Lock()

    async def send_to(peer, message):
        if peer is not None and not peer.closed:
            try:
                await peer.send_json(message)
                return True
            except (ConnectionError, RuntimeError):
                pass
        return False

    async def notify(room, message):
        for name in ('host', 'guest'):
            await send_to(room[name], message)

    async def control(room, enabled=False):
        async with room['control_lock']:
            enabled = bool(enabled and room['approved'] and room['agent_ready'])
            previous = room['control']
            agent = room['agent']
            if agent is not None:
                delivered = await send_to(agent, {'type': 'control', 'enabled': enabled})
                enabled = enabled and delivered
            else:
                enabled = False
            room['control'] = enabled
            if previous != enabled:
                await notify(room, {'type': 'control-state', 'enabled': enabled})

    async def shutdown(_app):
        peers = []
        for room in list(rooms.values()):
            room['approved'] = False
            await control(room)
            peers.extend(room[name] for name in ('host', 'guest', 'agent') if room[name] is not None)
        await asyncio.gather(*(peer.close(code=1001, message=b'Server shutdown') for peer in peers),
                             return_exceptions=True)

    app.on_shutdown.append(shutdown)

    async def native_agent(request):
        # Browsers may not pair an agent. Only the local CLI knows this secret.
        if request.headers.get('Origin') is not None:
            raise web.HTTPForbidden(text='Use o agente nativo.')
        ws = web.WebSocketResponse(heartbeat=10, max_msg_size=16384)
        await ws.prepare(request)
        room = None
        try:
            auth = await asyncio.wait_for(ws.receive_json(), 10)
            if not isinstance(auth, dict):
                return ws
            code, token = auth.get('code'), auth.get('token')
            target = rooms.get(code) if isinstance(code, str) else None
            if (not target or not isinstance(token, str) or not token.isascii()
                    or not secrets.compare_digest(token, target['agent_token']) or target['agent'] is not None):
                await ws.send_json({'type': 'error'})
                return ws
            room = target
            room['agent'] = ws
            await ws.send_json({'type': 'authenticated'})
            ready = await asyncio.wait_for(ws.receive_json(), 150)
            if not isinstance(ready, dict) or ready.get('type') != 'ready':
                return ws
            room['agent_ready'] = True
            room['backend'] = str(ready.get('backend', 'Agente nativo'))[:160]
            await notify(room, {'type': 'agent-status', 'ready': True, 'backend': room['backend']})
            async for _ in ws:
                # Native agent only receives events; readiness is its only message.
                pass
        except (asyncio.TimeoutError, ValueError, TypeError):
            pass
        finally:
            if room is not None and room['agent'] is ws:
                room['agent'] = None
                room['agent_ready'] = False
                await control(room)
                await notify(room, {'type': 'agent-status', 'ready': False})
            await ws.close()
        return ws

    @web.middleware
    async def headers(request, handler):
        response = await handler(request)
        response.headers.update({
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'",
            "Cache-Control": "no-store",
        })
        return response

    app.middlewares.append(headers)

    async def socket(request):
        # Reject cross-origin browser access, including local-network attacks.
        scheme = 'https' if request.secure else 'http'
        if request.headers.get('Origin') != f'{scheme}://{request.host}':
            raise web.HTTPForbidden(text='Origem inválida')
        ws = web.WebSocketResponse(heartbeat=25, max_msg_size=128 * 1024)
        await ws.prepare(request)
        room = None
        role = None
        count = 0
        window = time.monotonic()
        input_window, input_count = window, 0
        try:
            async for message in ws:
                if message.type != WSMsgType.TEXT:
                    continue
                now = time.monotonic()
                if now - window > 60:
                    window, count = now, 0
                try:
                    data = json.loads(message.data)
                    if not isinstance(data, dict):
                        raise ValueError()
                except (ValueError, TypeError):
                    await ws.send_json({'type': 'error', 'message': 'Mensagem inválida.'})
                    continue
                kind = data.get('type')
                if kind == 'input':
                    if role != 'guest' or not room or not room['approved'] or not room['control'] or not room['agent_ready']:
                        continue
                    if now - input_window > 1:
                        input_window, input_count = now, 0
                    input_count += 1
                    if input_count > 240:
                        await control(room)
                        continue
                    event = validate_input(data.get('payload'))
                    if event is not None:
                        async with room['control_lock']:
                            if room['control'] and room['approved'] and room['agent_ready']:
                                await send_to(room['agent'], {'type': 'input', 'payload': event})
                    continue
                count += 1
                if count > 120:
                    await ws.close(code=1008, message=b'Rate limit')
                    break
                if kind == 'create' and room is None:
                    async with lock:
                        if len(rooms) >= 1000:
                            await ws.send_json({'type': 'error', 'message': 'Servidor ocupado.'})
                            continue
                        code = secrets.token_hex(6).upper()
                        while code in rooms:
                            code = secrets.token_hex(6).upper()
                        room = {'code': code, 'host': ws, 'guest': None, 'approved': False, 'created': now,
                                'agent_token': secrets.token_urlsafe(32), 'agent': None,
                                'agent_ready': False, 'backend': '', 'control': False, 'control_lock': asyncio.Lock()}
                        rooms[code] = room
                        role = 'host'
                    await ws.send_json({'type': 'created', 'code': code, 'agentToken': room['agent_token']})
                elif kind == 'join' and room is None:
                    code = str(data.get('code', '')).replace(' ', '').replace('-', '').upper()
                    async with lock:
                        target = rooms.get(code)
                        if not target or target['guest'] or now - target['created'] > 600:
                            await ws.send_json({'type': 'error', 'message': 'Código inválido, expirado ou ocupado.'})
                            continue
                        room, role = target, 'guest'
                        room['guest'] = ws
                    await send_to(room['host'], {'type': 'request'})
                    await ws.send_json({'type': 'waiting'})
                elif kind == 'approve' and role == 'host' and room['guest'] and not room['approved']:
                    room['approved'] = True
                    await send_to(room['guest'], {'type': 'approved'})
                    await ws.send_json({'type': 'start'})
                    if room['agent_ready']:
                        await send_to(room['guest'], {'type': 'agent-status', 'ready': True, 'backend': room['backend']})
                elif kind == 'control-request' and role == 'guest' and room['approved']:
                    await send_to(room['host'], {'type': 'control-request'})
                elif kind == 'control-reject' and role == 'host' and room['approved']:
                    await send_to(room['guest'], {'type': 'control-rejected'})
                elif kind == 'control' and role == 'host':
                    payload = data.get('payload')
                    enabled = (isinstance(payload, dict) and payload.get('enabled') is True
                               and payload.get('monitor') is True and room['approved'] and room['agent_ready'])
                    await control(room, enabled)
                elif kind in ('offer', 'answer', 'ice') and room and room['approved']:
                    if (kind == 'offer' and role != 'host') or (kind == 'answer' and role != 'guest'):
                        continue
                    peer = room['guest' if role == 'host' else 'host']
                    if peer and not peer.closed:
                        await peer.send_json({'type': kind, 'payload': data.get('payload')})
                elif kind == 'reject' and role == 'host' and room['guest']:
                    await send_to(room['guest'], {'type': 'rejected'})
                    await room['guest'].close()
                elif kind == 'end':
                    break
        finally:
            if room:
                if role == 'host':
                    room['approved'] = False
                    await control(room)
                    rooms.pop(room['code'], None)
                    if room['agent'] is not None:
                        await room['agent'].close()
                    if room['guest'] and not room['guest'].closed:
                        await send_to(room['guest'], {'type': 'ended'})
                        await room['guest'].close()
                elif room['guest'] is ws:
                    room['guest'] = None
                    room['approved'] = False
                    await control(room)
                    if not room['host'].closed:
                        await send_to(room['host'], {'type': 'peer-left'})
            await ws.close()
        return ws

    async def index(request):
        return web.FileResponse(STATIC / 'index.html')

    app.router.add_get('/', index)
    app.router.add_get('/ws', socket)
    app.router.add_get('/agent', native_agent)
    app.router.add_static('/static/', STATIC)
    return app


def main():
    parser = argparse.ArgumentParser(description='LSNDesk — compartilhamento de tela')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--cert', help='Certificado TLS PEM')
    parser.add_argument('--key', help='Chave TLS PEM')
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key):
        parser.error('--cert e --key devem ser usados juntos')
    if args.host not in ('localhost', '127.0.0.1', '::1') and not args.cert:
        parser.error('Acesso pela rede exige --cert e --key (HTTPS).')
    context = None
    if args.cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(args.cert, args.key)
    web.run_app(create_app(), host=args.host, port=args.port, ssl_context=context)


if __name__ == '__main__':
    main()
