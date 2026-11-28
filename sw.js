self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const reqUrl = new URL(event.request.url);
  let targetUrl = null;

  // 1. Direct request through /tailnet-proxy/http://...
  if (reqUrl.pathname.startsWith('/tailnet-proxy/')) {
    targetUrl = reqUrl.pathname.replace('/tailnet-proxy/', '') + reqUrl.search;
  }
  // 2. Relative asset request from the iframe, detected via the referrer
  else if (event.request.referrer) {
    try {
      const refUrl = new URL(event.request.referrer);
      if (refUrl.pathname.startsWith('/tailnet-proxy/')) {
        const baseTarget = new URL(refUrl.pathname.replace('/tailnet-proxy/', ''));
        targetUrl = baseTarget.origin + reqUrl.pathname + reqUrl.search;
      }
    } catch (_) {}
  }

  if (!targetUrl) return;

  event.respondWith((async () => {
    const allClients = await self.clients.matchAll({ type: 'window' });
    const hostClient = allClients.find(client => client.frameType === 'top-level');

    if (!hostClient) {
      return new Response('No active host tab found.', { status: 503 });
    }

    const bodyBuf = ['GET', 'HEAD'].includes(event.request.method)
      ? null
      : await event.request.arrayBuffer();

    return new Promise((resolve) => {
      const channel = new MessageChannel();

      channel.port1.onmessage = (e) => {
        if (!e.data.ok) {
          resolve(new Response('Tailscale proxy error: ' + e.data.error, { status: 502 }));
        } else {
          // Remove security headers that could block iframe embedding
          const headers = new Headers(e.data.headers);
          headers.delete('x-frame-options');
          headers.delete('content-security-policy');

          resolve(new Response(e.data.body, {
            status: e.data.status,
            statusText: e.data.statusText,
            headers
          }));
        }
      };

      hostClient.postMessage(
        {
          type: 'PROXY_FETCH',
          payload: {
            url: targetUrl,
            method: event.request.method,
            headers: Object.fromEntries(event.request.headers.entries()),
            body: bodyBuf
          }
        },
        [channel.port2]
      );
    });
  })());
});
