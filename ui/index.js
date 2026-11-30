/* ============================================================
   ojee-remote — module UI.

   A device list and three ways to use a machine:

     devices   one card per machine, each carrying Screen, Shell
               and Files with their own reachability — a screen
               and a shell fail independently. Picking is a
               deliberate act — auto-connecting to "the first
               device" meant a spinner against a dual-boot
               machine that was switched off.

     screen    the ported rdp.ojee.net client, fullscreen.
               See ./session.js.

     shell     a terminal over SSH. See ./shell.js.

     files     that machine's filesystem over SFTP, on the same
               connection. See ./files.js.

   The three share one device list, one presence stream and
   one set of credentials on the gateway, which is why "ssh
   instead of rdp" is a view here and not a module of its own.

   Everything about actually driving a remote desktop lives in
   session.js. This file used to carry a second, lesser
   implementation of that — a panel with a canvas in it — and
   having two connect paths in one module was how they drifted.
   ============================================================ */

// ojee-ui3's line icons (icons3.svg, inlined by the console or the standalone
// page) plus the few this module adds in the same language — see ./ui3.js.
import { ic, ensureIcons } from './ui3.js';

let ctx = null;
let root = null;
let devices = [];

let sessionMod = null;    // lazily imported ./session.js
let shellMod = null;      // lazily imported ./shell.js
let filesMod = null;      // lazily imported ./files.js
let stopSession = null;   // teardown of whichever one is running
let inSession = false;


/* ── devices ──────────────────────────────────────────────────────────── */

/*
 * One landing view: every machine, each with its three verbs on the card.
 * This used to be three tabs — Screen, Shell, Files — each showing the same
 * device list filtered and captioned differently, so "open a terminal on the
 * pavilion" was tab, then card, then terminal, and a machine's screen and shell
 * state were never on screen together. Now the card is the machine and the
 * buttons are what you can do to it.
 */

/** The three verbs, and what each needs from a device. */
const ACTIONS = [
  { id: 'screen', label: 'Screen', icon: 'i-monitor',
    has: (d) => d.transport !== 'ssh',
    up: (d) => d.online, ms: (d) => d.latencyMs, err: (d) => d.error,
    none: 'no screen — this machine is terminal-only' },
  { id: 'shell', label: 'Shell', icon: 'i-terminal',
    has: (d) => d.hasShell,
    up: (d) => d.shellOnline, ms: (d) => d.shellLatencyMs, err: (d) => d.shellError,
    none: 'no ssh block in devices.json' },
  { id: 'files', label: 'Files', icon: 'i-folder',
    has: (d) => d.hasShell,
    up: (d) => d.shellOnline, ms: (d) => d.shellLatencyMs, err: (d) => d.shellError,
    none: 'files come over SFTP — add an ssh block' },
];

const stateOf = (a, d) => {
  if (!a.has(d)) return { key: 'na', text: 'n/a' };
  const up = a.up(d);
  if (up === true) return { key: 'on', text: Number.isFinite(a.ms(d)) ? `${Math.round(a.ms(d))}ms` : 'online' };
  if (up === false) return { key: 'off', text: 'offline' };
  return { key: 'wait', text: 'checking' };
};

function deviceCard(d, i) {
  const states = ACTIONS.map((a) => stateOf(a, d));
  const anyOn = states.some((st) => st.key === 'on');
  const anyWait = states.some((st) => st.key === 'wait');
  const offErr = ACTIONS.map((a) => (a.has(d) && a.up(d) === false ? a.err(d) : null)).find(Boolean);
  const head = anyOn ? 'online' : anyWait ? 'checking…' : `offline${offErr ? ` · ${offErr}` : ''}`;
  const headKind = anyOn ? 'var(--ok)' : anyWait ? 'var(--warn)' : 'var(--fg-3)';
  const kind = d.transport === 'ssh' ? 'ssh' : `${d.transport}${d.hasFallback ? ' · rdp' : ''}${d.hasShell ? ' · ssh' : ''}`;
  // Offline looks unavailable (dimmed) WITHOUT being disabled: a click still
  // explains why. Not offered at all (no ssh block, a terminal-only box) is
  // truly disabled.
  const btns = ACTIONS.map((a, k) => {
    const st = states[k];
    return `
      <div class="rd-act">
        <button type="button" class="btn rd-act-btn"
                data-act="${a.id}" data-dev="${ctx.esc(d.id)}"
                ${st.key === 'na' ? 'disabled' : ''} ${st.key === 'off' ? 'style="opacity:.55"' : ''}
                title="${ctx.esc(st.key === 'na' ? a.none : `${a.label} · ${st.key === 'off' ? (a.err(d) || 'offline') : st.text}`)}">
          ${ic(a.icon)}<span>${a.label}</span>
        </button>
        <span class="st rd-act-state rd-act--${st.key}"><span class="dot" aria-hidden="true"></span><span>${ctx.esc(st.text)}</span></span>
      </div>`;
  }).join('');
  return `
    <article class="panel rd-card${anyOn ? '' : anyWait ? ' rd-card--wait' : ' rd-card--off'}" style="--i:${i}">
      <header class="rd-card-head">
        <span class="rd-card-ic">${ic(d.transport === 'ssh' ? 'i-server' : 'i-monitor', 'l')}</span>
        <span class="rd-card-title">
          <span class="rd-card-name">${ctx.esc(d.name)}</span>
          <span class="st"><span class="dot" style="--c:${headKind}"></span><span>${ctx.esc(head)}</span></span>
        </span>
        <span class="tag rd-card-meta">${ctx.esc(kind)}</span>
      </header>
      <div class="rd-acts">${btns}</div>
    </article>`;
}

function chooser() {
  const cards = devices.map(deviceCard).join('');
  const empty = `<div class="panel"><div class="empty">${ic('i-warn')}
      <b>No devices configured</b><p>Add one to devices.json on the gateway.</p></div></div>`;
  return `
  <section class="page rd-choose">
    <header class="ph">
      <div><h1>Devices</h1>
      <p>Take over the screen, open a terminal, or move files. Offline ones say why.</p></div>
    </header>
    <div class="rd-cards">${cards || empty}</div>
  </section>`;
}

function showChooser() {
  inSession = false;
  // The session owns a WebSocket, timers and a body class. Let it clean up
  // after itself rather than trusting innerHTML to do it.
  try { stopSession?.(); } catch { /* already torn down */ }
  stopSession = null;
  paintChooser();
}

function paintChooser() {
  root.innerHTML = chooser();
  root.querySelectorAll('.rd-act-btn[data-act]').forEach((b) => b.addEventListener('click', () => {
    const d = devices.find((x) => x.id === b.dataset.dev);
    const a = ACTIONS.find((x) => x.id === b.dataset.act);
    if (!d || !a || !a.has(d)) return;
    if (a.up(d) === false) {
      ctx.toast('warn', `${d.name} · ${a.label} is offline`,
        a.err(d) || (a.id === 'screen' ? 'Nothing is answering on that machine.' : 'sshd is not answering on that machine.'));
      return;
    }
    if (a.id === 'shell') enterShell(d);
    else if (a.id === 'files') enterFiles(d);
    else enterSession(d.id);
  }));
}

/* ── session ──────────────────────────────────────────────────────────── */

async function enterSession(id) {
  inSession = true;
  if (!sessionMod) sessionMod = await import(`${ctx.base}/ui/session.js`);
  if (!document.getElementById('rs-css')) {
    const link = document.createElement('link');
    link.id = 'rs-css';
    link.rel = 'stylesheet';
    link.href = `${ctx.base}/ui/session.css`;
    document.head.appendChild(link);
  }
  stopSession = sessionMod.startSession({
    host: root,
    ctx,
    deviceId: id,
    onExit: showChooser,
  });
}

async function enterShell(device) {
  inSession = true;
  if (!shellMod) shellMod = await import(`${ctx.base}/ui/shell.js`);
  if (!document.getElementById('sh-css')) {
    const link = document.createElement('link');
    link.id = 'sh-css';
    link.rel = 'stylesheet';
    link.href = `${ctx.base}/ui/shell.css`;
    document.head.appendChild(link);
  }
  stopSession = shellMod.startShell({
    host: root,
    ctx,
    deviceId: device.id,
    deviceName: device.name,
    onExit: showChooser,
  });
}

async function enterFiles(device) {
  inSession = true;
  if (!filesMod) filesMod = await import(`${ctx.base}/ui/files.js`);
  if (!document.getElementById('fs-css')) {
    const link = document.createElement('link');
    link.id = 'fs-css';
    link.rel = 'stylesheet';
    link.href = `${ctx.base}/ui/files.css`;
    document.head.appendChild(link);
  }
  stopSession = filesMod.startFiles({
    host: root,
    ctx,
    deviceId: device.id,
    deviceName: device.name,
    onExit: showChooser,
  });
}

/* ── module contract ──────────────────────────────────────────────────── */

export default {
  async mount(mountEl, context) {
    root = mountEl;
    ctx = context;

    if (!document.getElementById('rd-css')) {
      const link = document.createElement('link');
      link.id = 'rd-css';
      link.rel = 'stylesheet';
      link.href = `${ctx.base}/ui/remote.css`;
      document.head.appendChild(link);
    }

    ensureIcons();
    devices = (await ctx.api('/devices')).devices || [];
    showChooser();

    ctx.sse('/events', {
      events: {
        devices: ({ devices: next }) => {
          devices = next;
          // Only repaint the chooser. Repainting during a session would tear
          // down the very screen the user is working in.
          if (!inSession) paintChooser();
        },
      },
    });
  },

  /**
   * One view now. Re-selecting it from the console's nav returns to the
   * device list, tearing down whatever is running first: a terminal and a
   * desktop both own a WebSocket, and leaving one open behind the other is
   * how you end up typing into a machine you can no longer see.
   */
  async setView() {
    if (inSession) showChooser();
  },

  async unmount() {
    try { stopSession?.(); } catch { /* already torn down */ }
    stopSession = null;
    sessionMod = null;
    shellMod = null;
    filesMod = null;
    inSession = false;
    devices = [];
    root = null;
    ctx = null;
  },
};
