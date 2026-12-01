"""Visible, outbound-only native input agent, tied to one consented session."""
import argparse
import asyncio
import getpass
import json
import os
import ssl
import sys
import time
from contextlib import suppress
from urllib.parse import urlsplit

import aiohttp

from .backends import DesktopBackend, PortalBackend
from .input import validate_input


def agent_url(server):
    value = urlsplit(server)
    if value.scheme not in ('http', 'https') or not value.hostname or value.username or value.password or value.query or value.fragment or value.path not in ('', '/'):
        raise ValueError('Informe a origem do servidor, por exemplo https://lsndesk.exemplo:8765')
    if value.scheme == 'http' and value.hostname not in ('localhost', '127.0.0.1', '::1'):
        raise ValueError('O agente exige HTTPS fora de localhost.')
    return ('wss' if value.scheme == 'https' else 'ws') + '://' + value.netloc + '/agent'


async def run_agent(args, token, backend_factory=None):
    url = agent_url(args.server)
    context = ssl.create_default_context(cafile=args.ca) if args.ca else True
    backend = None
    try:
        async with aiohttp.ClientSession() as client:
            async with client.ws_connect(url, ssl=context, heartbeat=10, max_msg_size=16384) as ws:
                await ws.send_json({'code': args.code.replace('-', '').replace(' ', '').upper(), 'token': token})
                reply = await asyncio.wait_for(ws.receive_json(), 10)
                if reply.get('type') != 'authenticated':
                    raise RuntimeError('Código ou segredo do agente inválido, ou agente já conectado.')
                if backend_factory:
                    backend = await backend_factory()
                elif os.environ.get('XDG_SESSION_TYPE') == 'wayland' or os.environ.get('WAYLAND_DISPLAY'):
                    backend = await PortalBackend().start()
                elif sys.platform == 'win32' or (sys.platform.startswith('linux') and os.environ.get('DISPLAY')):
                    backend = DesktopBackend()
                else:
                    raise RuntimeError('Este agente exige Windows, uma sessão X11 ou Wayland com portal RemoteDesktop.')
                await ws.send_json({'type': 'ready', 'backend': backend.name})
                print(f'Agente conectado: {backend.name}', flush=True)
                print('Controle desativado até a aprovação na tela do LSNDesk. Ctrl+C encerra o agente.', flush=True)
                enabled = False
                last_activity = time.monotonic()
                while not ws.closed:
                    if getattr(backend, 'closed', None) is not None and backend.closed.is_set():
                        raise RuntimeError('A permissão de controle foi revogada pelo sistema.')
                    try:
                        message = await ws.receive(timeout=1)
                    except asyncio.TimeoutError:
                        if time.monotonic() - last_activity > 3:
                            await backend.release()
                        continue
                    if message.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                        break
                    if message.type != aiohttp.WSMsgType.TEXT:
                        continue
                    data = json.loads(message.data)
                    if data.get('type') == 'control':
                        enabled = data.get('enabled') is True
                        await backend.release()
                        print('Controle ATIVO' if enabled else 'Controle desativado', flush=True)
                    elif data.get('type') == 'release':
                        await backend.release()
                    elif data.get('type') == 'input' and enabled:
                        event = validate_input(data.get('payload'))
                        if event:
                            last_activity = time.monotonic()
                            await backend.event(event)
    finally:
        if backend:
            await backend.close()


def main():
    parser = argparse.ArgumentParser(description='LSNDesk — agente de mouse e teclado, executado no computador compartilhado')
    parser.add_argument('--server', required=True, help='Origem HTTPS do servidor (HTTP apenas em localhost)')
    parser.add_argument('--code', required=True, help='Código da sessão mostrada no navegador deste computador')
    parser.add_argument('--ca', help='Certificado CA PEM adicional para servidor privado')
    args = parser.parse_args()
    try:
        agent_url(args.server)
        print('Execute somente no computador que está compartilhando a tela. Não envie o segredo ao visitante.')
        token = getpass.getpass('Segredo do agente (exibido somente para quem compartilha): ').strip()
        if not token:
            parser.error('O segredo do agente é obrigatório.')
        asyncio.run(run_agent(args, token))
    except KeyboardInterrupt:
        print('\nAgente encerrado. Entradas liberadas.')
    except Exception as error:
        parser.exit(1, f'Agente encerrado: {error}\n')


if __name__ == '__main__':
    main()
