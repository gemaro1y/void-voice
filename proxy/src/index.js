/**
 * VOID reverse proxy — Cloudflare Worker.
 *
 * Проксирует HTTP и WebSocket трафик на Render-оригинал, чтобы сайт
 * открывался там, где onrender.com блокируется.
 */
const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

export default {
  async fetch(request, env) {
    const origin = String(env.ORIGIN || '').replace(/\/+$/, '');
    if (!origin) return new Response('ORIGIN is not configured', { status: 500 });

    const url = new URL(request.url);

    // диагностика: /__proxy/health
    if (url.pathname === '/__proxy/health') {
      try {
        const res = await fetch(`${origin}/healthz`, { cf: { cacheTtl: 0 } });
        return Response.json(
          { ok: res.ok, origin, status: res.status, body: (await res.text()).slice(0, 500) },
          { headers: { 'cache-control': 'no-store' } }
        );
      } catch (err) {
        return Response.json(
          { ok: false, origin, error: String(err) },
          { status: 502, headers: { 'cache-control': 'no-store' } }
        );
      }
    }

    const target = new URL(url.pathname + url.search, origin);

    const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();
    if (upgrade === 'websocket') return proxyWebSocket(request, target);

    const headers = new Headers(request.headers);
    for (const h of HOP_BY_HOP) headers.delete(h);
    headers.delete('host');
    headers.set('X-Forwarded-Host', url.host);
    headers.set('X-Forwarded-Proto', 'https');
    const ip = request.headers.get('CF-Connecting-IP');
    if (ip) headers.set('X-Forwarded-For', ip);

    const init = { method: request.method, headers, redirect: 'manual' };
    if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;

    let res;
    try {
      res = await fetch(target.toString(), init);
    } catch (err) {
      return new Response(`Origin unavailable: ${err.message}`, {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    const out = new Headers(res.headers);
    const location = out.get('Location');
    if (location && location.includes(new URL(origin).host)) {
      out.set('Location', location.replace(origin, url.origin));
    }
    out.set('X-Proxied-By', 'void-voice-proxy');

    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
  },

  // пингуем Render, чтобы бесплатный инстанс не засыпал
  async scheduled(_controller, env, ctx) {
    const origin = String(env.ORIGIN || '').replace(/\/+$/, '');
    if (!origin) return;
    ctx.waitUntil(fetch(`${origin}/healthz`, { cf: { cacheTtl: 0 } }).catch(() => {}));
  },
};

function proxyWebSocket(request, target) {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const wsUrl = target.toString().replace(/^http/, 'ws');
  let upstream;
  try {
    upstream = new WebSocket(wsUrl);
  } catch (err) {
    try {
      server.close(1011, 'upstream connect failed');
    } catch {
      /* ignore */
    }
    return new Response(`WebSocket origin failed: ${err.message}`, { status: 502 });
  }

  let closed = false;
  const closeBoth = (code, reason) => {
    if (closed) return;
    closed = true;
    try {
      server.close(code || 1000, reason || '');
    } catch {
      /* ignore */
    }
    try {
      upstream.close(code || 1000, reason || '');
    } catch {
      /* ignore */
    }
  };

  server.addEventListener('message', (event) => {
    try {
      upstream.send(event.data);
    } catch {
      closeBoth(1011, 'relay failed');
    }
  });
  upstream.addEventListener('message', (event) => {
    try {
      server.send(event.data);
    } catch {
      closeBoth(1011, 'relay failed');
    }
  });
  server.addEventListener('close', (event) => closeBoth(event.code, event.reason));
  upstream.addEventListener('close', (event) => closeBoth(event.code, event.reason));
  server.addEventListener('error', () => closeBoth(1011, 'client error'));
  upstream.addEventListener('error', () => closeBoth(1011, 'upstream error'));

  return new Response(null, { status: 101, webSocket: client });
}
