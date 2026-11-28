const CDN =
  'https://cdn.jsdelivr.net/npm/@ai-ecoverse/wasm-tailscale@1.104.1-13/dist';

importScripts(`${CDN}/wasm_exec.js`);

const WASM_URL = `${CDN}/main.wasm`;

let ipn = null;
let starting = false;
let pendingAuthKey = '';

const memoryState = new Map();

function reportLoginError(err) {
  postMessage({
    type: 'state',
    state: 'Login error: ' + (err.message || String(err))
  });
}

function loginWithKey(authKey) {
  try {
    const result = authKey ? ipn.login(authKey) : ipn.login();

    if (result instanceof Error) {
      throw result;
    }

    if (result && typeof result.catch === 'function') {
      result.catch(reportLoginError);
    }
  } catch (err) {
    reportLoginError(err);
  }
}

// Start Tailscale
async function startTailscale(authKey = '') {
  if (authKey) {
    pendingAuthKey = authKey;
  }

  if (ipn) {
    const key = pendingAuthKey;
    pendingAuthKey = '';
    loginWithKey(key);
    return;
  }

  if (starting) return;

  starting = true;

  try {
    postMessage({
      type: 'state',
      state: 'Loading Tailscale WASM...'
    });

    const go = new Go();
    const response = await fetch(WASM_URL);

    if (!response.ok) {
      throw new Error(
        `WASM download failed: HTTP ${response.status}`
      );
    }

    const result = await WebAssembly.instantiateStreaming(
      response,
      go.importObject
    );

    postMessage({
      type: 'state',
      state: 'Starting Go runtime...'
    });

    const goPromise = go.run(result.instance);

    let attempts = 0;

    while (typeof globalThis.newIPN !== 'function') {
      if (attempts++ > 100) {
        throw new Error('Could not initialize newIPN.');
      }

      await new Promise(resolve => setTimeout(resolve, 50));
    }

    postMessage({
      type: 'state',
      state: 'Initializing Tailscale...'
    });

    const node = globalThis.newIPN({
      hostname: 'ytea-web-browser',

      stateStorage: {
        setState: (key, value) => {
          memoryState.set(key, value);
        },

        getState: (key) => memoryState.get(key) ?? ''
      }
    });

    if (node instanceof Error) {
      throw node;
    }

    ipn = node;

    ipn.run({
      notifyState: (state) => {
        postMessage({
          type: 'state',
          state
        });
      },

      notifyBrowseToURL: (url) => {
        postMessage({
          type: 'auth_url',
          url
        });
      },

      notifyPanicRecover: (error) => {
        postMessage({
          type: 'state',
          state: 'Tailscale error: ' + error
        });
      }
    });

    postMessage({
      type: 'state',
      state: 'Tailscale started.'
    });

    const key = pendingAuthKey;
    pendingAuthKey = '';
    loginWithKey(key);

    goPromise.catch(err => {
      postMessage({
        type: 'state',
        state: 'Go runtime stopped: ' + err.message
      });

      ipn = null;
    });
  } catch (err) {
    ipn = null;
    pendingAuthKey = '';

    postMessage({
      type: 'state',
      state: 'Error: ' + (err.message || String(err))
    });

    console.error('Tailscale WASM error:', err);
  } finally {
    starting = false;
  }
}

self.onmessage = async (e) => {
  const {
    type,
    id,
    payload,
    authKey
  } = e.data;

  if (type === 'init') {
    await startTailscale(
      typeof authKey === 'string' ? authKey.trim() : ''
    );
    return;
  }

  if (type === 'fetch') {
    if (!ipn) {
      postMessage({
        type: 'fetch_result',
        id,
        ok: false,
        error: 'Tailscale is not connected yet.'
      });
      return;
    }

    try {
      const response = await ipn.fetch({ url: payload.url, method: 'GET' });
      const contentType = response.headers.find(([name]) => name.toLowerCase() === 'content-type');
      if (!contentType || !/^\s*(text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(contentType[1])) {
        response.cancel();
        throw new Error('Only HTML pages can be previewed.');
      }

      const decoder = new TextDecoder();
      let html = '';
      let size = 0;
      while (true) {
        const chunk = await response.read();
        if (chunk === null) break;
        size += chunk.byteLength;
        if (size > 5 * 1024 * 1024) {
          response.cancel();
          throw new Error('Page exceeds the 5 MB limit.');
        }
        html += decoder.decode(chunk, { stream: true });
      }
      html += decoder.decode();
      postMessage({ type: 'fetch_result', id, ok: true, status: response.status, html });

    } catch (err) {
      postMessage({
        type: 'fetch_result',
        id,
        ok: false,
        error: err.message || String(err)
      });
    }
  }
};
