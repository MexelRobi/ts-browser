const proxyPrefix = new URL('tailnet-proxy/', self.registration.scope).pathname;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

function proxyUrl(value, base, token) {
  const raw = value.trim();
  if (!raw || /^(#|data:|blob:|javascript:|mailto:|tel:)/i.test(raw)) return value;
  if (raw.startsWith(proxyPrefix) || raw.startsWith(self.location.origin + proxyPrefix)) return value;
  try {
    const url = new URL(raw, base);
    if (!['http:', 'https:'].includes(url.protocol)) return value;
    return proxyPrefix + token + '/' + url.protocol.slice(0, -1) + '/' +
      encodeURIComponent(url.host) + url.pathname + url.search + url.hash;
  } catch (error) {
    console.error('Could not rewrite URL:', value, error);
    return value;
  }
}

function rewriteCss(css, base, token) {
  return css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (match, quote, url) =>
    'url(' + quote + proxyUrl(url, base, token) + quote + ')'
  ).replace(/(@import\s+)(["'])([^"']+)\2/gi, (match, prefix, quote, url) =>
    prefix + quote + proxyUrl(url, base, token) + quote
  );
}

function rewriteHtml(html, base, token) {
  html = html.replace(/<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']?content-security-policy\b)[^>]*>/gi, '');
  const rewriteTag = tag => tag.replace(
    /\b(src|href|action|poster)\s*=\s*(["'])(.*?)\2/gi,
    (match, attr, quote, url) => attr + '=' + quote + proxyUrl(url, base, token) + quote
  );
  html = html.replace(/<[a-z][^>]*>/gi, rewriteTag);
  html = html.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, block =>
    block.replace(/(^<style\b[^>]*>)([\s\S]*?)(<\/style\s*>$)/i,
      (match, open, css, close) => open + rewriteCss(css, base, token) + close)
  );

  const options = JSON.stringify({ base, token, prefix: proxyPrefix }).replace(/</g, '\\u003c');
  const bootstrap = `<script>
(() => {
  const options = ${options};
  function proxied(value) {
    if (typeof value !== 'string') return value;
    if (!value || /^(#|data:|blob:|javascript:|mailto:|tel:)/i.test(value)) return value;
    if (value.startsWith(options.prefix) || value.startsWith(location.origin + options.prefix)) return value;
    let url = new URL(value, options.base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return value;
    if (url.origin === location.origin) {
      url = new URL(url.pathname + url.search + url.hash, options.base);
    }
    return options.prefix + options.token + '/' + url.protocol.slice(0, -1) + '/' +
      encodeURIComponent(url.host) + url.pathname + url.search + url.hash;
  }
  const originalFetch = window.fetch;
  window.fetch = function(input, init) {
    if (input instanceof Request) return originalFetch.call(this, new Request(proxied(input.url), input), init);
    return originalFetch.call(this, proxied(String(input)), init);
  };
  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    return originalOpen.call(this, method, proxied(String(url)), ...rest);
  };
  const originalSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    if (/^(src|href|action|poster)$/i.test(name)) value = proxied(String(value));
    return originalSetAttribute.call(this, name, value);
  };
  for (const [type, property] of [
    [HTMLScriptElement, 'src'], [HTMLImageElement, 'src'], [HTMLLinkElement, 'href'],
    [HTMLAnchorElement, 'href'], [HTMLFormElement, 'action'], [HTMLIFrameElement, 'src'],
    [HTMLSourceElement, 'src']
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(type.prototype, property);
    if (descriptor && descriptor.configurable && descriptor.set) {
      Object.defineProperty(type.prototype, property, {
        ...descriptor,
        set(value) { descriptor.set.call(this, proxied(String(value))); }
      });
    }
  }
})();
</script>`;
  const baseTag = '<base href="' + proxyUrl(base, base, token) + '">';
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, match => match + baseTag + bootstrap);
  }
  return baseTag + bootstrap + html;
}

async function requestHost(token, payload) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const hosts = clients.filter(client =>
    client.frameType === 'top-level' && client.url.startsWith(self.registration.scope)
  );
  if (!hosts.length) throw new Error('No active browser tab found.');

  return new Promise((resolve, reject) => {
    const ports = [];
    const timer = setTimeout(() => {
      for (const port of ports) port.close();
      reject(new Error('The browser tab did not respond.'));
    }, 35000);
    for (const host of hosts) {
      const channel = new MessageChannel();
      ports.push(channel.port1);
      channel.port1.onmessage = event => {
        clearTimeout(timer);
        for (const port of ports) port.close();
        resolve(event.data);
      };
      host.postMessage({ type: 'PROXY_FETCH', token, payload }, [channel.port2]);
    }
  });
}

self.addEventListener('fetch', event => {
  const requestUrl = new URL(event.request.url);
  if (!requestUrl.pathname.startsWith(proxyPrefix)) return;
  const match = requestUrl.pathname.slice(proxyPrefix.length).match(/^([^/]+)\/(https?)\/([^/]+)(\/.*)?$/);
  if (!match) {
    event.respondWith(new Response('Invalid proxy URL.', { status: 400 }));
    return;
  }

  event.respondWith((async () => {
    try {
      const [, token, scheme, host, path = '/'] = match;
      const target = new URL(scheme + '://' + decodeURIComponent(host) + path + requestUrl.search);
      const body = ['GET', 'HEAD'].includes(event.request.method) ? null : await event.request.arrayBuffer();
      const result = await requestHost(token, {
        url: target.href,
        method: event.request.method,
        headers: Array.from(event.request.headers.entries()),
        destination: event.request.destination,
        body
      });
      if (!result.ok) throw new Error(result.error);

      const headers = new Headers(result.headers);
      for (const name of ['x-frame-options', 'content-security-policy', 'content-security-policy-report-only',
        'cross-origin-resource-policy', 'content-length', 'content-encoding', 'set-cookie']) {
        headers.delete(name);
      }

      let responseBody = result.body;
      const type = headers.get('content-type') || '';
      const base = result.url || target.href;
      if (event.request.method !== 'HEAD' && /(?:text\/html|text\/css)/i.test(type)) {
        const encoding = type.match(/charset\s*=\s*["']?([^;"'\s]+)/i);
        const text = new TextDecoder(encoding ? encoding[1] : 'utf-8').decode(result.body);
        if (/text\/html/i.test(type)) {
          responseBody = rewriteHtml(text, base, token);
          headers.set('content-type', 'text/html; charset=utf-8');
        } else {
          responseBody = rewriteCss(text, base, token);
          headers.set('content-type', 'text/css; charset=utf-8');
        }
      }
      if (event.request.method === 'HEAD' || [204, 205, 304].includes(result.status)) responseBody = null;
      return new Response(responseBody, {
        status: result.status,
        statusText: result.statusText,
        headers
      });
    } catch (error) {
      console.error('Tailnet proxy failed:', error);
      return new Response('Tailnet proxy error: ' + (error.message || String(error)), { status: 502 });
    }
  })());
});
