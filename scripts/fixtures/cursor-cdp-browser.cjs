// Local stand-in for Chrome's debugging pipe. Evaluate the helper's actual DOM
// expressions so changes to its selectors and playback guards remain observable.
const { createReadStream, createWriteStream } = require('node:fs');
const net = require('node:net');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const webRequire = createRequire(require.resolve('../../apps/web/package.json'));
// The real helper starts its first 3-second protocol deadline as soon as it
// spawns Chrome. Prepare the DOM in the test process first. The short-lived
// browser child only relays the two Chrome pipes to this case's local socket.
function connectBrowser() {
  const socket = net.createConnection(process.env.CURSOR_CDP_SOCKET);
  socket.on('error', error => { throw error; });
  socket.once('connect', () => {
    socket.write(JSON.stringify({ pid: process.pid }) + '\0');
    createReadStream(null, { fd: 3 }).pipe(socket);
    socket.pipe(createWriteStream(null, { fd: 4 }));
  });
}

async function openBrowser(mode, socketPath) {
  const { JSDOM } = webRequire('jsdom');

  const report = { pid: null, methods: [], actions: [] };
  const sessionId = 'fixture-session';
  const dom = new JSDOM('<main id="movie_player"><video></video></main>', { runScripts: 'outside-only' });
  const { document, Element } = dom.window;
  const player = document.getElementById('movie_player');
  const video = player.querySelector('video');

  // JSDOM has no layout or media backend. Supply only geometry, visibility, and
  // a media clock; diagnostic selection and control decisions run in the helper.
  Element.prototype.getClientRects = function () {
    return this.isConnected && this.style.display !== 'none' ? [{}] : [];
  };
  Object.defineProperty(Element.prototype, 'innerText', { get() { return this.textContent; } });

  let paused = false;
  let offset = 0;
  let started = Date.now();
  let modal;
  function record(kind) {
    report.actions.push({ kind, advertising: player.classList.contains('ad-showing'),
      modal: Boolean(modal?.getClientRects().length) });
  }
  function time() { return offset + (paused ? 0 : (Date.now() - started) / 1000); }
  Object.defineProperties(video, {
    readyState: { value: 4 }, videoWidth: { value: 640 }, videoHeight: { value: 360 },
    duration: { value: 3600 }, paused: { get() { return paused; } },
    currentTime: { get: time, set(seconds) { record('seek'); offset = seconds; started = Date.now(); } },
  });
  video.play = async () => {
    record('play');
    if (paused) { started = Date.now(); paused = false; }
  };
  video.pause = () => { record('pause'); offset = time(); paused = true; };

  function append(tag, attributes, text, parent = document.body) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    element.textContent = text;
    parent.append(element);
    return element;
  }

  function navigate() {
    switch (mode) {
      case 'english_wall':
      case 'localized_wall':
        append('p', { class: 'ytp-error' }, mode === 'english_wall'
          ? 'Sign in to confirm your age.' : 'この動画を視聴するにはログインしてください。', player);
        break;
      case 'page_consent':
        append('form', { action: '/consent' }, 'Before you continue to the video');
        break;
      case 'unknown_diagnostic':
        player.remove();
        document.body.textContent = '予期しない画面の診断情報';
        break;
      case 'unrelated_alert':
      case 'nonmodal_dialog':
        append('div', { role: mode === 'unrelated_alert' ? 'alert' : 'dialog' }, 'A playback notification');
        break;
      case 'unknown_modal':
      case 'textless_modal':
      case 'unlabeled_modal':
      case 'hidden_modal':
      case 'transient_modal':
        modal = append('div', { role: 'dialog', 'aria-modal': 'true' }, mode === 'unknown_modal' ? 'Confirm settings' : '');
        if (mode === 'textless_modal') modal.setAttribute('aria-label', 'Loading');
        if (mode === 'hidden_modal') modal.style.display = 'none';
        if (mode === 'transient_modal') setTimeout(() => modal.remove(), 750);
        break;
      case 'short_ad':
      case 'persistent_ad': {
        const ad = append('span', { class: 'ytp-ad-text' }, 'Advertisement', player);
        player.classList.add('ad-showing');
        if (mode === 'short_ad') setTimeout(() => { ad.remove(); player.classList.remove('ad-showing'); }, 750);
        break;
      }
    }
  }

  let browserSocket;
  function send(message) { browserSocket.write(JSON.stringify(message) + '\0'); }
  function handle(command) {
    const { id, method, params } = command;
    report.methods.push(method);
    let result = {};
    let error;
    switch (method) {
      case 'Target.createTarget': result = { targetId: 'fixture-target' }; break;
      case 'Target.attachToTarget': result = { sessionId }; break;
      case 'Page.enable':
      case 'Network.enable':
      case 'Emulation.setDeviceMetricsOverride': break;
      case 'Page.navigate': navigate(); break;
      case 'Runtime.evaluate':
        result = { result: { value: dom.window.eval(params.expression) } };
        break;
      case 'Page.captureScreenshot':
        if (mode === 'screenshot_reject') error = { code: -32000, message: 'Synthetic capture failure' };
        else result = { data: mode === 'empty_image' ? '' : JPEG };
        break;
      default: throw new Error('Unexpected browser command: ' + method);
    }
    if (method === 'Page.navigate' && mode === 'network_cap') {
      send({ method: 'Network.dataReceived', sessionId, params: { encodedDataLength: 8 * 1024 * 1024 } });
    }
    if (method === 'Page.captureScreenshot' && mode === 'screenshot_timeout') return;
    send(error ? { id, error } : { id, result });
  }

  // A single black pixel, encoded as JPEG.
  const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP7//2Q==';

  const server = net.createServer(socket => {
    browserSocket = socket;
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\0')) !== -1) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (report.pid === null) report.pid = message.pid;
        else handle(message);
      }
    });
    // The production helper intentionally kills the child when a budget expires.
    socket.on('error', error => {
      if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  return {
    report,
    async close() {
      browserSocket?.destroy();
      dom.window.close();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

module.exports = { connectBrowser, openBrowser };
