/* ============================================================
   The Shell view: a terminal on a device, over the gateway's
   /shell WebSocket.

   Same bargain as the screen session — the browser holds no
   credential and never speaks to the machine directly — but a
   terminal is far simpler than a desktop: bytes in, bytes out,
   plus a size.

   What it does carry over from the screen session, because a
   phone still cannot do it otherwise:

     the key row   Esc, Tab, arrows, Ctrl. A terminal without
                   Ctrl-C on a touchscreen is a read-only log.
                   It sits at the bottom, on the keyboard's
                   edge, and is shown by default on a touch
                   screen. Ctrl latches: tap it, then a letter.
     ⌨             raises the OS keyboard.

   Full screen like the Screen page. On a phone the frame follows
   the VISUAL viewport, so when the keyboard opens the terminal
   shrinks to the space above it (iOS only shrinks the visual
   viewport) instead of the prompt vanishing under the keys.

   xterm.js is a UMD bundle, so it is loaded as a classic script
   from /vendor rather than imported. That keeps the module a
   plain ES module with no build step.
   ============================================================ */

import { ic, ensureIcons, takeover } from './ui3.js';

let loading = null;

/** Load xterm.js + the fit addon once, from the gateway's /vendor. */
function loadXterm(base) {
  if (window.Terminal && window.FitAddon) return Promise.resolve();
  if (loading) return loading;

  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.id = 'xterm-css';
  css.href = `${base}/vendor/xterm.css`;
  if (!document.getElementById('xterm-css')) document.head.appendChild(css);

  const script = (src) => new Promise((ok, fail) => {
    const el = document.createElement('script');
    el.src = src;
    el.onload = ok;
    el.onerror = () => fail(new Error(`failed to load ${src}`));
    document.head.appendChild(el);
  });

  loading = script(`${base}/vendor/xterm.js`)
    .then(() => script(`${base}/vendor/addon-fit.js`))
    .catch((e) => { loading = null; throw e; });
  return loading;
}

/**
 * ojee-ui3's terminal surface, which is dark in both themes. (This read
 * --bg-1 and --ink before, names ojee-ui3 does not have or flips: in the light
 * theme that drew near-black text on a black ground.) The cursor is the
 * dark-theme cyan in either theme: the light theme's teal disappears on black.
 */
function themeFromCss() {
  const v = (n, dflt) => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || dflt;
  return {
    background: v('--term', '#0c0c0d'),
    foreground: v('--term-fg', '#d8d8dc'),
    cursor: '#2fd8ee',
    cursorAccent: v('--term', '#0c0c0d'),
    selectionBackground: 'rgba(47, 216, 238, 0.28)',
  };
}

const KEYS = [
  ['Ctrl', null],
  ['Esc', '\x1b'], ['Tab', '\t'], ['↑', '\x1b[A'], ['↓', '\x1b[B'],
  ['←', '\x1b[D'], ['→', '\x1b[C'], ['Home', '\x1b[H'], ['End', '\x1b[F'],
  ['PgUp', '\x1b[5~'], ['PgDn', '\x1b[6~'], ['^C', '\x03'], ['^D', '\x04'],
  ['^Z', '\x1a'], ['^L', '\x0c'],
];

/**
 * @param {object} o
 * @param {HTMLElement} o.host      where to render
 * @param {object} o.ctx            module context (base, esc, icon, toast)
 * @param {string} o.deviceId
 * @param {string} o.deviceName
 * @param {Function} o.onExit       back to the chooser
 * @returns {Function} teardown
 */
/** Connection state → the status dot's colour, as the Screen page uses it. */
const KIND = {
  connecting: 'info', reconnecting: 'info',
  connected: 'ok', ready: 'ok',
  closed: 'warn', disconnected: 'warn',
  error: 'err',
};

export function startShell({ host, ctx, deviceId, deviceName, onExit }) {
  ensureIcons();
  const touch = window.matchMedia('(pointer: coarse)').matches;
  host.innerHTML = `
    <section class="rx rsh">
      <header class="rx-head">
        <button type="button" class="ib" data-act="exit" title="Back" aria-label="Back">${ic('i-back', 'l')}</button>
        <div class="rx-title">
          <span class="rx-name"><b>${ctx.esc(deviceName || deviceId)}</b><span>Shell</span></span>
          <span class="st rx-state" data-kind="info"><span class="dot live"></span><span class="sh-state-t">connecting</span></span>
        </div>
        <div class="rx-acts">
          <button type="button" class="ib" data-act="keys" aria-pressed="${touch}" title="Special keys" aria-label="Special keys">${ic('i-command', 'l')}</button>
          ${touch ? `<button type="button" class="ib" data-act="kbd" title="Show keyboard" aria-label="Show keyboard">${ic('i-keyboard', 'l')}</button>` : ''}
          <button type="button" class="ib" data-act="reconnect" title="Reconnect" aria-label="Reconnect">${ic('i-refresh', 'l')}</button>
        </div>
      </header>
      <div class="sh-term"></div>
      <div class="keys sh-keys" role="group" aria-label="Special keys"${touch ? '' : ' hidden'}>
        ${KEYS.map(([label, seq], i) => `<button type="button" class="key${seq == null ? ' sh-ctrl' : ''}" data-key="${i}"${seq == null ? ' aria-pressed="false" title="Ctrl for the next key"' : ''}>${ctx.esc(label)}</button>`).join('')}
      </div>
    </section>`;
  takeover(true);

  const $ = (sel) => host.querySelector(sel);
  const view = $('.rsh');
  const stateEl = $('.rx-state');
  const termEl = $('.sh-term');
  const keysEl = $('.sh-keys');
  const ctrlEl = $('.sh-ctrl');

  let term = null;
  let fit = null;
  let ws = null;
  let disposed = false;
  let ro = null;
  let ctrl = false;               // the latched Ctrl of the key row

  const setCtrl = (on) => {
    ctrl = on;
    ctrlEl.classList.toggle('on', on);
    ctrlEl.setAttribute('aria-pressed', String(on));
  };

  const setState = (state, detail) => {
    if (!stateEl) return;
    const kind = KIND[state] || 'info';
    stateEl.dataset.state = state;
    stateEl.dataset.kind = kind;
    stateEl.querySelector('.dot').classList.toggle('live', kind === 'info');
    stateEl.querySelector('.sh-state-t').textContent = detail ? `${state} · ${detail}` : state;
  };

  // ── the keyboard (phones) ───────────────────────────────────────────
  // iOS leaves the layout viewport alone when its keyboard opens and shrinks
  // only the visual one; the frame follows the visual viewport while the
  // keyboard is up. Where the browser resizes the layout instead (Android with
  // interactive-widget=resizes-content) the difference is zero and nothing is
  // overridden.
  const vv = window.visualViewport;
  const onViewport = () => {
    if (!vv || disposed) return;
    const open = window.innerHeight - vv.height > 80;
    view.classList.toggle('kbd-open', open);
    if (open) {
      view.style.setProperty('--rx-h', `${Math.round(vv.height)}px`);
      view.style.setProperty('--rx-top', `${Math.round(vv.offsetTop)}px`);
    } else {
      view.style.removeProperty('--rx-h');
      view.style.removeProperty('--rx-top');
    }
  };
  vv?.addEventListener('resize', onViewport);
  vv?.addEventListener('scroll', onViewport);

  const sendSize = () => {
    if (!term || ws?.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }));
  };

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    // ctx.base is the module's mount path; the WS lives beside its API.
    const base = `${proto}://${location.host}${ctx.base}`;
    const url = `${base}/shell?device=${encodeURIComponent(deviceId)}&cols=${term.cols}&rows=${term.rows}`;

    setState('connecting');
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => sendSize();
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.t !== 'status') return;
        if (msg.state === 'ready') { setState('connected'); term.focus(); }
        else if (msg.state === 'error') {
          setState('error', msg.detail);
          term.writeln(`\r\n\x1b[31m${msg.detail || 'connection failed'}\x1b[0m`);
        } else setState(msg.state, msg.detail);
        return;
      }
      term.write(new Uint8Array(ev.data));
    };
    ws.onclose = () => {
      if (disposed) return;
      // Distinguish "the shell exited" from "the link dropped": the server
      // says 'closed' before a clean end, so only an unexplained close is
      // worth shouting about.
      if (stateEl.dataset.state !== 'closed' && stateEl.dataset.state !== 'error') {
        setState('disconnected');
        term.writeln('\r\n\x1b[33mdisconnected — Reconnect is at the top right\x1b[0m');
      }
    };
    ws.onerror = () => setState('error', 'websocket');
  }

  (async () => {
    try {
      await loadXterm(ctx.base);
    } catch (e) {
      setState('error', e.message);
      ctx.toast?.('err', 'Terminal failed to load', e.message);
      return;
    }
    if (disposed) return;

    const mono = getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim();
    // xterm measures a cell once, on open. Measured against the fallback face
    // while Geist Mono is still loading, every column came out the wrong width.
    try { await document.fonts?.load('14px "Geist Mono"'); } catch { /* fallback face */ }
    if (disposed) return;
    term = new window.Terminal({
      // Resolved, not a var(): xterm measures the font on a canvas, where a
      // CSS variable is just an unknown family name.
      fontFamily: mono || 'ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: 14,
      cursorBlink: true,
      scrollback: 5000,
      // A phone keyboard inserts composed text; without this, dead keys and
      // autocorrect land as garbage.
      screenReaderMode: false,
      theme: themeFromCss(),
    });
    fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(termEl);
    fit.fit();

    term.onData((d) => {
      // Latched Ctrl: the next character becomes its control code (c → ^C).
      if (ctrl && d.length === 1) {
        const c = d.toUpperCase().charCodeAt(0);
        if ((c >= 64 && c <= 95) || d === ' ') d = String.fromCharCode(d === ' ' ? 0 : c & 0x1f);
        setCtrl(false);
      }
      if (ws?.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(d));
    });

    // Resize follows the element, not the window: the console's sidebar can
    // collapse without the window changing size at all.
    ro = new ResizeObserver(() => {
      try { fit.fit(); sendSize(); } catch { /* not laid out yet */ }
    });
    ro.observe(termEl);

    connect();
  })();

  // A key must not take focus from the terminal: on a phone, focus leaving
  // xterm's hidden textarea is what drops the keyboard.
  keysEl.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) e.preventDefault(); });

  // On the view, not on `host`: host is the module's root and outlives this
  // page, so a listener there kept answering clicks after you had left.
  view.addEventListener('click', (e) => {
    const key = e.target.closest('[data-key]');
    if (key) {
      const [, seq] = KEYS[Number(key.dataset.key)] || [];
      if (seq == null) setCtrl(!ctrl);
      else {
        if (ws?.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(seq));
        setCtrl(false);
      }
      term?.focus();
      return;
    }
    const btn = e.target.closest('[data-act]');
    const act = btn?.dataset.act;
    if (act === 'exit') onExit?.();
    else if (act === 'keys') {
      keysEl.hidden = !keysEl.hidden;
      btn.setAttribute('aria-pressed', String(!keysEl.hidden));
    } else if (act === 'kbd') term?.focus();
    else if (act === 'reconnect') {
      try { ws?.close(); } catch { /* already gone */ }
      term?.reset();
      connect();
    }
  });

  return () => {
    disposed = true;
    vv?.removeEventListener('resize', onViewport);
    vv?.removeEventListener('scroll', onViewport);
    takeover(false);
    try { ro?.disconnect(); } catch { /* never observed */ }
    try { ws?.close(); } catch { /* already gone */ }
    try { term?.dispose(); } catch { /* never opened */ }
    ws = null; term = null; fit = null;
  };
}
