/**
 * ojee-remote — browser remote desktop, as an ojee-console module.
 *
 * Runs on the always-on box and dials each source over the tailnet. Serves the
 * module contract (`/module.json`, `/ui/index.js`, `/api/*`) plus a `/guac`
 * WebSocket that bridges the browser to guacd.
 *
 * The three things this rewrite exists to fix, all of which were failures of
 * *not knowing*, not of protocol:
 *
 *   1. Switching monitors tore down the RDP session and the client reconnected
 *      on a blind 1.2s timer — often before the compositor had finished, which
 *      is the black screen. Now the host agent confirms the switch landed
 *      (measured: 95-334ms) and the client holds the last frame until the new
 *      connection produces a real one.
 *
 *   2. Reconnects were scheduled from four places and could stack, so one drop
 *      produced several overlapping attempts that each killed the next. Now
 *      there is one reconnect controller with capped backoff, and it gives up
 *      loudly instead of retrying forever behind a spinner.
 *
 *   3. Every failure rendered as the same red "disconnected". Now "device
 *      offline", "switching monitor", "reconnecting (3/5)" and "session ended"
 *      are distinct, because the response to each is different.
 */

import 'dotenv/config';

import express from 'express';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import GuacamoleLite from 'guacamole-lite';
import GuacCrypt from 'guacamole-lite/lib/Crypt.js';

import { DeviceRegistry } from './devices.js';
import { HostAgents } from './agents.js';
import { createAgentProxy } from './agent-proxy.js';
import { createShellBridge } from './shell.js';
import { createFileService, sftpError } from './files.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const {
  PORT = '8200',
  HOST = '0.0.0.0',
  DEVICES_FILE = join(ROOT, 'devices.json'),
  GUAC_KEY = '',
  GUACD_HOST = '127.0.0.1',
  GUACD_PORT = '4822',
  PRESENCE_INTERVAL_MS = '5000',
} = process.env;

// guacd is only needed for rdp/vnc devices — the Linux path goes through the
// host agent, and an ssh device has no pixels at all. A deployment without a
// single RDP screen should not be forced to run guacd or invent a key for it.
const NEEDS_GUACD = () => devices.devices.some(
  (d) => d.transport === 'rdp' || d.transport === 'vnc' || d.fallback);

const devices = new DeviceRegistry({
  file: DEVICES_FILE,
  intervalMs: Number(PRESENCE_INTERVAL_MS),
});
const agents = new HostAgents();

if (NEEDS_GUACD() && (!GUAC_KEY || GUAC_KEY.length !== 32)) {
  // guacamole-lite's AES-256-CBC needs exactly 32 bytes. A wrong length fails
  // deep inside the crypt layer with an opaque error at first connect, so it
  // is checked at boot where the message can actually help.
  throw new Error(
    'GUAC_KEY must be exactly 32 characters for rdp/vnc devices.\n'
    + '  Generate: openssl rand -hex 16\n'
    + '  (agent-backed devices do not need it — remove the rdp/vnc devices to drop the requirement.)',
  );
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '32kb' }));

/* ── module contract ────────────────────────────────────────────────────── */

const MANIFEST = {
  id: 'remote',
  name: 'Remote',
  version: pkg.version,
  // One view. Screen, Shell and Files used to be three, each the same device
  // list with a different verb; now every device card carries all three, so
  // a machine's screen and shell state are on screen together and nothing
  // takes a tab, then a card, then the thing you wanted.
  views: [
    { id: 'devices', label: 'Devices', icon: 'i-monitor' },
  ],
  ui: '/ui/index.js',
  health: '/api/health',
  icon: 'i-monitor',
  // Machines (ojee-fleet) is where these devices are reached from now: its
  // host cards carry Screen / Shell / Files and open this module's session
  // pages in place. This module stays mounted for those pages, its streams
  // and its file API, but has no nav entry and no overview row of its own.
  nav: false,
  hidden: true,
  capabilities: ['sse', 'fullscreen', 'webcodecs'],
};

app.get('/module.json', (_req, res) => res.json(MANIFEST));

app.get('/api/health', (_req, res) => {
  const list = devices.list();
  const online = list.filter((d) => d.online === true);
  res.json({
    // Health is about THIS service. It used to be `online.length > 0`, which
    // made the gateway report itself broken whenever the laptop was switched
    // off — so the console greyed the module out, pointed its nav entry at
    // Settings, and the phone announced "Remote is unreachable" every time
    // the laptop went in a bag. The gateway was fine throughout. Which
    // devices are reachable is in the summary, where it is information.
    ok: true,
    reason: null,
    devices: list.length,
    online: online.length,
    transports: {
      agent: list.filter((d) => d.transport === 'agent').length,
      rdp: list.filter((d) => d.transport !== 'agent').length,
    },
    guacd: NEEDS_GUACD() ? `${GUACD_HOST}:${GUACD_PORT}` : 'not required',
  });
});

/**
 * The console's front page.
 *
 * What is worth knowing before you open this module is whether the machine you
 * want is reachable right now — not how many devices are configured, which
 * never changes. A dual-boot pair means exactly one of the two is up at a
 * time, so "1 of 3" is the healthy state and the names are the information.
 */
app.get('/api/summary', (_req, res) => {
  const list = devices.list();
  const online = list.filter((d) => d.online === true);
  const offline = list.filter((d) => d.online === false);
  const unknown = list.filter((d) => d.online == null);

  const facts = [
    { k: 'Reachable', v: online.length ? online.map((d) => d.name).join(', ') : 'nothing' },
    offline.length ? { k: 'Offline', v: offline.map((d) => d.name).join(', ') } : null,
    // Latency is the one number here that changes and that you would act on:
    // a link that has gone from 8ms to 400ms is a session that will feel awful
    // before you have finished opening it.
    online.length && Number.isFinite(online[0].latencyMs)
      ? { k: 'Latency', v: online.map((d) => `${d.name} ${Math.round(d.latencyMs)}ms`).slice(0, 2).join(' · ') }
      : null,
    unknown.length ? { k: 'Not probed yet', v: unknown.map((d) => d.name).join(', ') } : null,
  ].filter(Boolean).slice(0, 4);

  // A device being off is not something this module can fix or should warn
  // about: every device here is a personal machine you connect to when you
  // want it, and a laptop being shut down is how laptops are used. Whether a
  // machine is healthy is fleet's question. This card says what you could
  // connect to right now, and stays quiet about the rest.
  res.json({
    status: 'ok',
    headline: online.length
      ? `${online.length} of ${list.length} reachable`
      : list.length === 1
        ? `${list[0].name} is offline`
        : 'nothing to connect to right now',
    facts,
    alerts: [],
  });
});

/* ── devices ────────────────────────────────────────────────────────────── */

app.get('/api/devices', (_req, res) => res.json({ devices: devices.list() }));

/**
 * Live device state over SSE. Presence flips are pushed rather than polled by
 * every open tab: with a dual-boot machine the interesting event is a device
 * coming back after a reboot, and you want the picker to notice on its own.
 */
app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();
  req.socket.setNoDelay(true);

  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('devices', { devices: devices.list() });

  const unsubscribe = subscribe((list) => send('devices', { devices: list }));
  // Without a heartbeat an idle proxy eventually decides the connection is
  // dead and drops it silently — the UI keeps its stale list and never notices.
  const beat = setInterval(() => res.write(': keep-alive\n\n'), 15000);

  req.on('close', () => { unsubscribe(); clearInterval(beat); });
});

const subscribers = new Set();
const subscribe = (fn) => { subscribers.add(fn); return () => subscribers.delete(fn); };
const broadcast = (list) => { for (const fn of subscribers) { try { fn(list); } catch { /* one bad subscriber must not stop the rest */ } } };

/* ── monitors ───────────────────────────────────────────────────────────── */

app.get('/api/devices/:id/monitors', async (req, res) => {
  const d = devices.get(req.params.id);
  if (!d) return res.status(404).json({ error: 'unknown_device' });

  if (d.transport !== 'agent' && d.monitors !== 'primary-switch') {
    // multimon sends every screen in one stream; the client crops locally, so
    // there is nothing for the server to enumerate.
    return res.json({ mode: d.monitors, monitors: [] });
  }
  try {
    const monitors = await agents.monitors(d);
    res.json({ mode: d.monitors, monitors });
  } catch (e) {
    res.status(502).json({ error: 'agent_unreachable', detail: e.message });
  }
});

/**
 * Discard the host's saved portal grant and request a new one.
 *
 * Needed because a grant covers exactly the displays ticked in the dialog and
 * cannot be widened: plug in a monitor afterwards and the agent can see it
 * through the compositor but never capture it. A prompt appears on that
 * machine — someone has to accept it, which is the point.
 */
app.post('/api/devices/:id/regrant', async (req, res) => {
  const d = devices.get(req.params.id);
  if (!d) return res.status(404).json({ error: 'unknown_device' });
  if (d.transport !== 'agent') {
    return res.status(400).json({ error: 'not_agent_backed',
      detail: 'only agent-backed devices have a portal grant' });
  }
  try {
    res.json(await agents.regrant(d));
  } catch (e) {
    res.status(502).json({ error: 'agent_unreachable', detail: e.message });
  }
});

/**
 * Is that machine's screen locked, and lift it if so.
 *
 * These exist because "the host is locked" was indistinguishable from "the
 * host is broken": gnome-remote-desktop refuses a connection to a locked
 * session, guacd reported upstream failure, and the client dialled again on a
 * timer forever. Now the reason is a fact the UI can state, with the one
 * action that fixes it next to it.
 */
app.get('/api/devices/:id/lock', async (req, res) => {
  const d = devices.get(req.params.id);
  if (!d) return res.status(404).json({ error: 'unknown_device' });
  try {
    res.json(await agents.lockState(d));
  } catch (e) {
    res.status(e.status || 502).json({ error: e.code || 'agent_unreachable', detail: e.message });
  }
});

app.post('/api/devices/:id/unlock', async (req, res) => {
  const d = devices.get(req.params.id);
  if (!d) return res.status(404).json({ error: 'unknown_device' });
  if (!d.agent?.url) {
    // An RDP-only device has no agent to ask, and saying so is better than a
    // 502 that reads like the machine is down.
    return res.status(501).json({ error: 'no_agent',
      detail: `${d.name} has no host agent, so its screen cannot be unlocked remotely` });
  }
  try {
    const r = await agents.unlock(d);
    res.status(r.ok ? 200 : 409).json(r);
  } catch (e) {
    res.status(e.status || 502).json({ error: e.code || 'agent_unreachable', detail: e.message });
  }
});

/**
 * Reboot a dual-boot machine into its other OS.
 *
 * The command is the device's `boot.command` from devices.json, run over its
 * own ssh connection — nothing in the request decides what runs. It sets a
 * one-shot firmware BootNext (Linux: efibootmgr; Windows: bcdedit
 * bootsequence) and reboots, so the boot after that returns on its own.
 * `confirm: true` in the body, like the router's restart: following a link
 * must not be able to take a machine down.
 */
app.post('/api/devices/:id/boot', async (req, res) => {
  const d = devices.get(req.params.id);
  if (!d) return res.status(404).json({ error: 'unknown_device' });
  if (!d.boot) return res.status(501).json({ error: 'no_boot', detail: `${d.name} has no boot block in devices.json` });
  if (req.body?.confirm !== true) return res.status(400).json({ error: 'confirm_required', detail: 'send {"confirm": true}' });
  if (!d.ssh) return res.status(409).json({ error: 'no_ssh', detail: `${d.name} needs an ssh block to be rebooted from here` });
  console.log(`[boot] ${d.id} -> ${d.boot.to} (${req.get('x-console-user') || 'local'})`);
  try {
    // The reboot usually kills the channel before an exit status arrives;
    // null is the expected answer, a non-zero code is a refusal.
    const r = await Promise.race([
      files.exec(d, d.boot.command),
      new Promise((resolve) => setTimeout(() => resolve({ code: null, stdout: '', stderr: '' }), 15_000)),
    ]);
    if (r.code && r.code !== 0) {
      return res.status(502).json({ error: 'boot_failed', detail: r.stderr || `exit ${r.code}` });
    }
    return res.json({ ok: true, device: d.id, to: d.boot.to });
  } catch (e) {
    return res.status(502).json({ error: 'ssh_failed', detail: e.message });
  }
});

/**
 * Switch which monitor is streamed.
 *
 * This does NOT return until the host agent confirms the compositor has
 * applied the change and RDP is accepting again. That is the entire fix: the
 * old client fired a blind 1.2s timer and reconnected into a half-rebuilt
 * session, which is what produced the black screens and the reconnect loop.
 */
app.post('/api/devices/:id/primary', async (req, res) => {
  const d = devices.get(req.params.id);
  if (!d) return res.status(404).json({ error: 'unknown_device' });
  if (d.monitors !== 'primary-switch') {
    return res.status(400).json({ error: 'not_switchable', mode: d.monitors });
  }

  const monitor = String(req.body?.monitor || '').trim();
  if (!monitor) return res.status(400).json({ error: 'monitor_required' });

  try {
    const result = await agents.setPrimary(d, monitor);
    res.json(result);
  } catch (e) {
    const status = e.status || 502;
    res.status(status).json({ error: e.code || 'switch_failed', detail: e.message });
  }
});

/* ── connection tokens ──────────────────────────────────────────────────── */

/**
 * Mint a one-shot encrypted connection token.
 *
 * Credentials ride inside AES-256-CBC ciphertext that only guacd's side can
 * read; the browser holds an opaque blob. That is what lets the client
 * reconnect without the server ever handing it a password.
 */
app.get('/api/devices/:id/token', async (req, res) => {
  const d = devices.get(req.params.id);
  if (!d) return res.status(404).json({ error: 'unknown_device' });

  const p = devices.presence.get(d.id);
  if (p?.online === false) {
    // Refuse early with a reason. Minting a token for an unreachable host just
    // moves the failure to a place with less context.
    return res.status(409).json({
      error: 'device_offline',
      detail: p.error ? `${d.host}:${d.port} — ${p.error}` : `${d.host}:${d.port} is not accepting connections`,
    });
  }

  // A device with a fixed size gets that size whoever connects; otherwise the
  // desktop is made to fit the browser that asked.
  const width = d.size?.w || Math.min(Number(req.query.width) || 1920, 8192);
  const height = d.size?.h || Math.min(Number(req.query.height) || 1080, 8192);

  // An agent-backed device asked for over guacd means the client cannot use
  // WebCodecs — iOS Safari being the case that matters — so serve its fallback
  // rather than refusing. Credentials come from the fallback block; the browser
  // only ever learns that one exists.
  const useFallback = d.transport === 'agent' || req.query.transport === 'rdp';
  const fb = useFallback ? d.fallback : null;
  if (useFallback && !fb) {
    return res.status(409).json({
      error: 'no_fallback',
      detail: `${d.name} has no rdp/vnc fallback — add a "fallback" block to devices.json`,
    });
  }
  const target = fb
    ? { protocol: fb.protocol, host: fb.host, port: fb.port,
        username: fb.username, password: fb.password, domain: '',
        security: fb.security, monitors: 'single', settings: {} }
    : d;

  const settings = target.protocol === 'rdp'
    ? {
        hostname: target.host,
        port: String(target.port),
        username: target.username,
        password: target.password,
        domain: target.domain,
        // NLA, not "any".
        //
        // gnome-remote-desktop requires CredSSP/NLA and refuses plain TLS with
        // HYBRID_REQUIRED_BY_SERVER. Guacamole's "any" lets the negotiation
        // pick, and when it picks TLS the handshake fails — the session dies
        // before a single frame arrives. Verified directly:
        //
        //   xfreerdp … /sec:tls  → ERRCONNECT_SECURITY_NEGO_CONNECT_FAILED
        //   xfreerdp … /sec:nla  → connects
        //
        // The previous build shipped 'any', which is a large part of why it
        // "kept disconnecting" independently of the monitor-switch bug.
        // Override per device via `settings` if a host needs something else —
        // some Windows configurations want 'tls' or 'rdp'.
        security: target.security || 'nla',
        // Both ends present self-signed certificates.
        'ignore-cert': 'true',
        // Lets the session resize cleanly if the server renegotiates rather
        // than stretching a stale framebuffer.
        'resize-method': 'display-update',
        'enable-wallpaper': 'true',
        // Windows can stream every monitor in one session; g-r-d cannot.
        ...(target.monitors === 'multimon' ? { 'enable-multimon': 'true' } : {}),
        ...target.settings,
      }
    : {
        hostname: target.host,
        port: String(target.port),
        password: target.password,
        ...target.settings,
      };

  const crypt = new GuacCrypt('AES-256-CBC', GUAC_KEY);
  const token = crypt.encrypt({
    connection: { type: target.protocol, settings: { ...settings, width: String(width), height: String(height), dpi: '96' } },
  });
  res.json({ token, protocol: target.protocol, monitors: target.monitors });
});

/* ── files over SFTP ────────────────────────────────────────────────────── */

const files = createFileService({ devices });

/** Resolve :id → a device with a shell, or answer why not. */
function fileDevice(req, res) {
  const d = devices.get(req.params.id);
  if (!d) { res.status(404).json({ error: 'unknown_device' }); return null; }
  if (!d.ssh) {
    res.status(409).json({
      error: 'no_shell',
      detail: `${d.name} has no ssh block in devices.json — files come over SFTP`,
    });
    return null;
  }
  return d;
}

/** Types a browser can show in a tab. Anything else downloads. HTML and SVG
 *  are deliberately plain text: they would run as the console's origin. */
const INLINE_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg',
  flac: 'audio/flac', wav: 'audio/wav',
  pdf: 'application/pdf',
};
const TEXT_EXT = new Set(['txt', 'md', 'log', 'csv', 'json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg',
  'js', 'mjs', 'ts', 'py', 'sh', 'c', 'h', 'cpp', 'rs', 'go', 'java', 'rb', 'php', 'css', 'html', 'htm',
  'svg', 'xml', 'sql', 'env', 'service']);
function mimeOf(name) {
  const ext = String(name).split('.').pop().toLowerCase();
  if (INLINE_TYPES[ext]) return INLINE_TYPES[ext];
  if (TEXT_EXT.has(ext) || !String(name).includes('.')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

/** One place to turn an SFTP failure into an HTTP one. */
function fileFail(res, e) {
  const { http, code, detail } = sftpError(e);
  if (res.headersSent) { res.destroy(); return; }
  res.status(e.http || http).json({ error: code, detail });
}

app.get('/api/devices/:id/fs', async (req, res) => {
  const d = fileDevice(req, res); if (!d) return;
  try { res.json(await files.list(d, req.query.path)); } catch (e) { fileFail(res, e); }
});

app.get('/api/devices/:id/fs/stat', async (req, res) => {
  const d = fileDevice(req, res); if (!d) return;
  try { res.json(await files.stat(d, req.query.path)); } catch (e) { fileFail(res, e); }
});

app.post('/api/devices/:id/fs/mkdir', async (req, res) => {
  const d = fileDevice(req, res); if (!d) return;
  try { res.json(await files.mkdir(d, req.body?.path, { parents: !!req.body?.parents })); } catch (e) { fileFail(res, e); }
});

app.post('/api/devices/:id/fs/copy', async (req, res) => {
  const d = fileDevice(req, res); if (!d) return;
  const { from, to } = req.body || {};
  if (!from || !to) return res.status(400).json({ error: 'from_and_to_required' });
  try { res.json(await files.copy(d, from, to)); } catch (e) { fileFail(res, e); }
});

/**
 * A folder, or several entries of one folder, as one .tar download. Headers
 * wait for the first byte: tar that fails at once (a name that vanished, a
 * folder that is not readable) should answer with its reason as JSON, not
 * with an empty file that looks like a successful download.
 */
app.get('/api/devices/:id/fs/archive', async (req, res) => {
  const d = fileDevice(req, res); if (!d) return;
  const dir = req.query.dir;
  const names = [].concat(req.query.name || []);
  if (!dir || !names.length) return res.status(400).json({ error: 'dir_and_name_required' });
  const base = names.length === 1 ? names[0] : (String(dir).split('/').filter(Boolean).pop() || 'files');
  const fname = `${base}.tar`;
  let ch;
  try { ch = await files.archive(d, dir, names); } catch (e) { return fileFail(res, e); }
  let stderr = '';
  let started = false;
  ch.stderr.on('data', (b) => { if (stderr.length < 4096) stderr += b; });
  ch.on('data', (b) => {
    if (!started) {
      started = true;
      res.status(200).set({
        'content-type': 'application/x-tar',
        'content-disposition': `attachment; filename="${fname.replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fname)}`,
        'cache-control': 'no-store',
      });
    }
    if (!res.write(b)) { ch.pause(); res.once('drain', () => ch.resume()); }
  });
  ch.on('exit', (code) => { ch.exitCode = code; });
  ch.on('close', () => {
    if (!started) {
      return res.status(ch.exitCode === 0 ? 200 : 409)
        .json({ error: 'archive_failed', detail: stderr.trim() || `tar exited ${ch.exitCode}` });
    }
    // GNU tar exits 1 for "file changed as we read it" — the archive is still
    // whole. Anything worse truncates the stream, which the browser reports.
    if (ch.exitCode > 1) { files.log.warn?.(`[files] archive ${dir}: ${stderr.trim()}`); res.destroy(); return; }
    res.end();
  });
  res.on('close', () => { if (!res.writableFinished) { try { ch.close(); } catch { /* gone */ } } });
});

app.post('/api/devices/:id/fs/move', async (req, res) => {
  const d = fileDevice(req, res); if (!d) return;
  const { from, to } = req.body || {};
  if (!from || !to) return res.status(400).json({ error: 'from_and_to_required' });
  try { res.json(await files.move(d, from, to)); } catch (e) { fileFail(res, e); }
});

app.post('/api/devices/:id/fs/delete', async (req, res) => {
  const d = fileDevice(req, res); if (!d) return;
  if (!req.body?.path) return res.status(400).json({ error: 'path_required' });
  try { res.json(await files.remove(d, req.body.path, { recursive: !!req.body.recursive })); } catch (e) { fileFail(res, e); }
});

/**
 * Download. Range is answered because a browser asks for it when a video is
 * played from here, and because an interrupted download should resume rather
 * than start again.
 */
app.get('/api/devices/:id/fs/download', async (req, res) => {
  const d = fileDevice(req, res); if (!d) return;
  try {
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const head = await files.stat(d, req.query.path);
    const size = head.size;
    let start = 0; let end = size ? size - 1 : 0;
    if (range) {
      start = range[1] ? Number(range[1]) : 0;
      end = range[2] ? Math.min(Number(range[2]), end) : end;
      if (start > end) {
        return res.status(416).set('content-range', `bytes */${size}`).end();
      }
    }
    const { stream, name } = await files.read(d, req.query.path,
      range ? { start, end } : {});

    res.status(range ? 206 : 200);
    // ?inline=1 is "open in a tab": the browser renders what it can (images,
    // video, PDFs, text) instead of saving it. Everything else stays an
    // attachment of unknown type, which is what makes a download a download.
    const inline = req.query.inline === '1';
    res.set({
      'content-type': inline ? mimeOf(name) : 'application/octet-stream',
      // nosniff keeps a file that is really HTML rendering as the text it was
      // labelled, rather than running as a page on the console's origin.
      ...(inline ? { 'x-content-type-options': 'nosniff' } : {}),
      'content-length': String(range ? end - start + 1 : size),
      'accept-ranges': 'bytes',
      // filename* carries non-ASCII names; filename is the fallback.
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    });
    stream.on('error', (e) => { files.log.warn?.(`[files] download ${name}: ${e.message}`); res.destroy(); });
    // A client that closes the tab mid-download must not leave the SFTP read
    // stream running against the device.
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (e) { fileFail(res, e); }
});

/**
 * Upload, as a raw body rather than multipart: the browser streams the File
 * straight through, so a 4 GB video never has to exist in memory on either
 * end. `offset` resumes a partial upload — ask /fs/stat what arrived, send
 * the rest.
 */
app.put('/api/devices/:id/fs/upload', async (req, res) => {
  const d = fileDevice(req, res); if (!d) return;
  const path = req.query.path;
  if (!path) return res.status(400).json({ error: 'path_required' });
  const offset = Number(req.query.offset) || 0;
  try {
    const { stream, path: p } = await files.write(d, path, { offset });
    let failed = null;
    stream.on('error', (e) => { failed = e; req.unpipe(stream); res.destroy(); });
    req.on('aborted', () => stream.destroy());
    req.pipe(stream);
    stream.on('close', () => {
      if (failed || res.headersSent) return;
      res.json({ path: p, offset });
    });
  } catch (e) { fileFail(res, e); }
});

/* ── static: module UI + standalone shell ───────────────────────────────── */

app.use('/ui', express.static(join(ROOT, 'ui'), {
  setHeaders: (res) => res.setHeader('cache-control', 'no-cache'),
}));
app.use('/guac-js', express.static(join(ROOT, 'node_modules', 'guacamole-common-js', 'dist', 'esm')));
// xterm.js for the Shell view, served the same way: from node_modules, no
// build step, no CDN. Three directories mounted on one path — express.static
// falls through, so /vendor/xterm.js, /vendor/xterm.css and
// /vendor/addon-fit.js each resolve from whichever package holds them.
const VENDOR = [
  ['@xterm', 'xterm', 'lib'],
  ['@xterm', 'xterm', 'css'],
  ['@xterm', 'addon-fit', 'lib'],
].map((parts) => join(ROOT, 'node_modules', ...parts));
for (const dir of VENDOR) app.use('/vendor', express.static(dir, { maxAge: '1h' }));
// The standalone shell. Mounted in a console this is never requested; served
// alone it is the whole front end. See the README — standalone is tested, not
// assumed, because this deployment only ever runs it mounted.
app.use(express.static(join(ROOT, 'public'), { extensions: ['html'] }));

/* ── guacd bridge ───────────────────────────────────────────────────────── */

const server = createServer(app);

const guac = NEEDS_GUACD() ? new GuacamoleLite(
  // `server: undefined` is load-bearing: guacamole-lite injects a default
  // `port: 8080` unless a `server` key is present, and ws refuses a config
  // holding both `port` and `noServer`.
  { server: undefined, noServer: true },
  { host: GUACD_HOST, port: Number(GUACD_PORT) },
  {
    crypt: { cypher: 'AES-256-CBC', key: GUAC_KEY },
    log: { level: 'ERRORS' },
    // Default 10s kills an idle viewing session and freezes the canvas on its
    // last frame — the "connects but not really" symptom. 0 disables it.
    maxInactivityTime: 0,
  },
) : null;

// guacamole-lite hijacks SIGTERM/SIGINT to close its ws server WITHOUT exiting
// the process, leaving a zombie that answers HTTP but 503s every tunnel and
// makes systemd restarts hang until SIGKILL. Detach; the default signal
// behaviour (exit) is what we want.
if (guac) {
  process.removeListener('SIGTERM', guac.sigTermHandler);
  process.removeListener('SIGINT', guac.sigIntHandler);
}

const agentProxy = createAgentProxy({ devices });
const shellBridge = createShellBridge({ devices });

server.on('upgrade', (req, socket, head) => {
  // Auth already happened: mounted, the console's three gates ran before it
  // proxied here; standalone, the tailnet is the boundary.

  // Agent-backed devices — the Linux path. The proxy attaches the agent's
  // bearer token, which the browser therefore never has to hold.
  if (agentProxy.handleUpgrade(req, socket, head)) return;

  // A terminal on the same device list. Claims /shell?device=<id>.
  if (shellBridge.handleUpgrade(req, socket, head)) return;

  const { pathname } = new URL(req.url, 'http://x');
  if (pathname === '/guac' && guac) {
    // guacamole-lite reads connectionSettings.connection off a token it
    // failed to decrypt — a TypeError in a promise that takes the whole
    // gateway down. One malformed ?token= (a client that got an error body
    // instead of a token, and asked for "undefined") must cost a 400, not
    // every open session.
    try {
      const token = new URL(req.url, 'http://x').searchParams.get('token') || '';
      if (!new GuacCrypt('AES-256-CBC', GUAC_KEY).decrypt(token)?.connection) throw new Error('no connection');
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    guac.webSocketServer.handleUpgrade(req, socket, head, (ws) =>
      guac.webSocketServer.emit('connection', ws, req));
    return;
  }
  socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
  socket.destroy();
});

/* ── boot ───────────────────────────────────────────────────────────────── */

devices.start({ onChange: broadcast });

server.listen(Number(PORT), HOST, () => {
  console.log(`ojee-remote ${pkg.version} on http://${HOST}:${PORT}`);
  console.log(`  guacd ${NEEDS_GUACD() ? `${GUACD_HOST}:${GUACD_PORT}` : 'not required (no rdp/vnc devices)'}`);
  for (const d of devices.devices) {
    const where = d.transport === 'agent' ? d.agent.url
      : d.transport === 'ssh' ? `ssh://${d.ssh.username}@${d.ssh.host}:${d.ssh.port}`
      : `${d.protocol}://${d.host}:${d.port}`;
    const shell = d.ssh && d.transport !== 'ssh' ? `  + shell ${d.ssh.username}@${d.ssh.host}:${d.ssh.port}` : '';
    console.log(`  ${d.id.padEnd(14)} ${d.transport.padEnd(6)} ${where}  [${d.monitors}]${shell}`);
  }
});

const shutdown = () => {
  devices.stop();
  shellBridge.close();
  files.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

export { app, server, devices, agents };
