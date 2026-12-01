"""Manual browser E2E harness: synthetic screen only, never captures the desktop.
Run: .venv/bin/python tests/browser_fixture.py, then open /fixture on :8767.
Not included in the production server routes.
"""
from pathlib import Path
from aiohttp import web
from lsndesk.server import create_app, STATIC

app = create_app()

async def fixture(request):
    html = (STATIC / 'index.html').read_text().replace(
        '<script src="/static/app.js"', '<script src="/fixture.js" defer></script><script src="/static/app.js"')
    return web.Response(text=html, content_type='text/html')

async def script(request):
    return web.FileResponse(Path(__file__).parent / 'browser_fixture.js')

app.router.add_get('/fixture', fixture)
app.router.add_get('/fixture.js', script)

if __name__ == '__main__':
    web.run_app(app, host='127.0.0.1', port=8767)
