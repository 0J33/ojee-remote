# ojee-remote

Browser remote desktop over a tailnet, plus a terminal and that machine's files. Multi-monitor,
presence-aware, and — the part that took the longest — **it never moves your primary display**.

Runs standalone or as an [ojee-console](../ojee-console) module.

> **2026-11: Remote has no page of its own in the console.** Its devices are reached from
> **Machines** (ojee-fleet), whose host cards open these Screen / Shell / Files pages in place. The
> manifest says `nav: false` and no longer offers a summary. New: `os` and `boot` per device —
> `{"to": "loq-windows", "label": "Reboot to Windows", "command": "sudo -n …/reboot-to-windows --now"}`
> — and `POST /api/devices/:id/boot {"confirm": true}`, which runs that fixed command over the
> device's ssh connection. A device whose ssh host is loopback (and not `"local": true`) loses
> Shell and Files instead of opening a shell on the gateway's own machine.

> **2026-11-26: the pages are ojee-ui3.** Screen, Shell and Files are full-screen pages on the
> console's design system (vendored `public/ojee-ui3.*`, `icons3.svg`, `fonts/`; shared helpers in
> `ui/ui3.js`), dialogs and the phone row menu are ojee-ui3 sheets. Hiding the Screen controls
> leaves a handle at the top edge; a three-finger tap, a swipe down from the top edge, or
> Ctrl+Alt+Shift+H also toggles them, and none of those reach the remote machine.

> **Status: the agent works end to end; the gateway is mid-migration.**
> `agent/` is complete and verified. `src/` still contains the older
> Guacamole/gnome-remote-desktop gateway and is being rewritten to proxy to agents instead.
> See [Status](#status).

---

## Why this exists

`gnome-remote-desktop` streams the **primary monitor and only the primary monitor**. There is no
`+multimon` on the server side. So "show me my other screen" can only mean "make that screen
primary" — which moves the GNOME top bar, the dock, and where new windows open. It rearranges the
desk of whoever is sitting at the machine.

That is not an acceptable price for changing a remote view.

It turns out g-r-d's limit is **g-r-d's choice, not Wayland's**. The desktop portal — the same one
OBS and Discord use when they ask which screen you want to share — will hand over any monitor, or
all of them, and never touches the primary flag:

```
org.freedesktop.portal.ScreenCast     v5, AvailableSourceTypes = 7
    MONITOR | WINDOW | VIRTUAL          any output, several at once
```

So this replaces gnome-remote-desktop rather than working around it.

---

## How it works

```
   browser                    gateway (always-on box)         agent (the machine with screens)
  ┌────────┐                 ┌─────────────────────┐         ┌──────────────────────────────┐
  │WebCodec│◀── H.264 ───────│  auth + presence    │◀── WS ──│ portal → PipeWire → VAAPI    │
  │ canvas │                 │  proxy per device   │         │ /dev/uinput ← input          │
  └────────┘── input ───────▶└─────────────────────┘────────▶└──────────────────────────────┘
```

**The gateway runs on the always-on box, not the laptop.** The previous build ran *on* the machine
being controlled, so it was unreachable in exactly the situations you wanted it: laptop asleep, or
booted into the other OS. Each machine is now a source the gateway dials over the tailnet, and a
dual-boot pair correctly shows exactly one of the two as online.

**Capture** is PipeWire, encoded with `vaapih264enc` on the Intel iGPU — deliberately not the
discrete GPU, so streaming never competes with a game or a CUDA job. On GNOME the frames come from
mutter's own `org.gnome.Mutter.ScreenCast` API (what the portal calls underneath), which records
every monitor by connector name with no dialog at all. The portal restores only the exact
selection it was granted, so plugging or unplugging a monitor put its picker back on the screen —
behind the lock screen, where nobody can answer it. The portal remains the fallback for desktops
without mutter (`AGENT_CAPTURE=portal|mutter|auto`).

**Input** is `/dev/uinput`, not the portal. GNOME refuses to persist an input grant
(`Remote desktop sessions cannot persist`), so the portal would prompt on every single connection.
uinput sits below the compositor, so Wayland is irrelevant and there is no prompt, ever.

**Transport** is H.264 over one WebSocket, decoded with WebCodecs. Chosen over WebRTC because it
reuses the console's already-authenticated proxy — no second auth path, no ICE, no TURN, which is
where "works at home, fails on cellular" usually comes from. Bitrate adapts from measured RTT and
how far behind the client is.


**A shell, on the same device list.** The Shell view opens a terminal over SSH: `/shell?device=<id>`,
a PTY on the far end, bytes both ways. It is a view rather than a module because "ssh instead of
rdp" is the same machines with a different verb — one `devices.json`, one presence poll, one set of
credentials on the gateway. A device can have both a screen and a shell; a headless box
(`"transport": "ssh"`) has only the shell and appears in that view alone.

```
   browser                      gateway                       the machine
  ┌────────┐                 ┌───────────┐                  ┌────────────┐
  │xterm.js│◀── bytes ───────│ ssh2 + PTY│◀─── SSH ────────▶│ your shell │
  └────────┘── keys/size ───▶└───────────┘                  └────────────┘
```

Credentials stay on the gateway exactly like the RDP ones: `keyFile`, `password`, or neither — with
neither, the gateway's own `ssh-agent` is used. Pin a host key with `ssh.fingerprint`; leave it out
and the first connection logs the fingerprint it saw, so there is something to paste in.

**Files ride that same connection.** SFTP is a subsystem of SSH, so the Files view needs no second
port, no second credential and nothing installed on the far end — Windows included, the moment
OpenSSH is enabled there. Connections are pooled per device and dropped after a minute idle:
dialling costs a second or two over a tailnet and a file browser makes a request per click, so a
connection per request would make every listing feel broken.

**Screen and shell are up or down separately.** The host agent can be dead while sshd answers, so
presence is probed for each: the Screen view asks about the agent (or RDP), Shell and Files ask
about sshd. Probing only the screen reported those machines as offline and the chooser refused the
click.
---

## Setup

### 1. On each Linux machine you want to reach

```bash
sudo apt install python3-gi python3-dbus gstreamer1.0-vaapi gstreamer1.0-plugins-{good,bad} python3-websockets
cd agent
```

On GNOME there is nothing to approve: every connected monitor is captured, and a hotplug rebuilds
the session silently. Elsewhere, run `python3 grant.py` once at the machine and select every
monitor you want reachable; the grant is saved as a restore token and later starts are silent.

Then run it:

```bash
AGENT_TOKEN=$(openssl rand -hex 32) \
PRIMARY_PREFERENCE=DP-1,eDP-1 \
python3 service.py
```

| Variable | Meaning |
|---|---|
| `AGENT_TOKEN` | **required.** Bearer token. The tailnet is the real boundary; this stops another peer on it watching your screen. |
| `PRIMARY_PREFERENCE` | Ordered list of connectors that should be primary — first one connected wins. `DP-1,eDP-1` means "the external monitor, or the built-in panel when it is unplugged". Leave unset to never touch the primary at all. |
| `AGENT_BIND` / `AGENT_PORT` | default `0.0.0.0:8210`. Bind to the tailnet address in production. |
| `AGENT_FPS` | default 30. |

`/dev/uinput` must be writable. Many systems already grant this by ACL; otherwise:

```bash
sudo usermod -aG input "$USER"
echo 'KERNEL=="uinput", GROUP="input", MODE="0660", OPTIONS+="static_node=uinput"' \
  | sudo tee /etc/udev/rules.d/60-uinput.rules
```

### 2. On the always-on box

```bash
npm install
cp .env.example .env && cp devices.example.json devices.json
# fill in GUAC_KEY (Windows/VNC devices) and each device's agent url + token
npm start
```

`devices.json` holds credentials and is gitignored. Keep it that way.

---

## The primary display is pinned, not moved

`PRIMARY_PREFERENCE` is enforced by a watcher in the agent: if anything moves the primary — a
hotplug, another app, a stray script — it is put back within one check interval (verified: moved
deliberately to `eDP-1`, restored to `DP-1` in 5 s).

Switching the *streamed* monitor no longer touches the primary at all, because capture no longer
depends on it. The old primary-switching path still exists behind `ALLOW_PRIMARY_SWITCH=1` for
setups where nobody sits at the machine, and refuses with an explanation otherwise.

---

## Windows

Windows RDP supports multi-monitor natively, so a Windows source needs no agent: point a device at
it with `"monitors": "multimon"` and guacd streams every screen in one canvas. Windows 11 **Pro**
or better (Home cannot host RDP). See `windows/`.

---

## Things that cost real debugging time

Written down because none of them announce themselves:

- **`security: 'any'` cannot work against gnome-remote-desktop.** It requires NLA and rejects
  plain TLS with `HYBRID_REQUIRED_BY_SERVER`. Guacamole's `any` lets negotiation pick, and when it
  picks TLS the session dies before a single frame. The previous build shipped `'any'`.
- **g-r-d wedges under session churn.** It completes the handshake — NLA succeeds, keymaps load,
  audio negotiates — and then sends no graphics, logging `BIO_should_retry retries exceeded` and
  `SSL routines::bad length`. Every client-visible signal says "connected". Only a restart clears
  it. This is a large part of why the old build sat on a black screen and retried forever.
- **PipeWire node IDs change every session** (observed 100/105/126 → 126/127/124 → 102/90/105).
  Match monitors by position and size.
- **One PipeWire fd per GStreamer pipeline.** `pipewiresrc` takes ownership and closes it on
  teardown; a shared fd makes every later pipeline silently produce nothing, which is
  indistinguishable from a dead monitor.
- **`xdg-desktop-portal-gnome` 46.2 segfaults** when a screencast client disconnects mid-request,
  leaving orphaned dialogs on screen whose process is already dead — clicking them does nothing.
- **`nvh264enc` is unusable on recent NVIDIA drivers** — every preset fails with
  "Selected preset not supported", because the plugin predates the driver dropping the legacy
  preset enums. VAAPI on the iGPU is better here anyway.
- **`asyncio.gather` does not cancel its siblings.** One disconnect leaked the sender, pinger and
  adapt loops and kept the encoder alive. Use `TaskGroup`.

---

## Status

| Piece | State |
|---|---|
| `agent/mutter.py` — every monitor, no grant, silent across hotplug | done, verified |
| `agent/portal.py` — persistent multi-monitor grant (non-GNOME fallback) | done, verified silent |
| `agent/capture.py` — PipeWire → H.264, live bitrate, encoder fallback | done, verified |
| `agent/inject.py` — absolute pointer + keyboard via uinput | done, verified |
| `agent/pin.py` — primary-display pinning | done, verified restoring |
| `agent/service.py` — WebSocket stream + input | done, verified in a browser |
| `src/` — gateway | **being rewritten** to proxy to agents; currently the older guacd path |
| `ui/` — module UI | **being rewritten** for WebCodecs; currently the older Guacamole client |
| `windows/` | not started |

Verified end to end on GNOME 46 / Wayland: three monitors granted in one dialog, silent restore,
1071 frames decoded in-browser with zero errors, switching to a portrait 1080×1920 monitor, primary
untouched throughout, and the encoder stopping when nobody is watching.

---

## Licence

MIT.

## A terminal instead of a desktop

Add an `ssh` block to any device in `devices.json` and it appears in the **Shell** view:

```jsonc
{
  "id": "loq-linux",
  "host": "loq",
  "transport": "agent",
  "agent": { "url": "http://loq:8210", "token": "…" },
  "ssh": {
    "username": "ojee",
    "keyFile": "~/.ssh/id_ed25519",   // or "password": "…", or neither for the gateway's ssh-agent
    "fingerprint": ""                  // paste the one the first connection logs
  }
}
```

A machine with nothing to look at is `"transport": "ssh"` and needs no agent, no guacd and no
`GUAC_KEY` — its presence is sshd answering, and it shows up in the Shell view only.

The terminal is xterm.js, served from `node_modules` at `/vendor` like `guac-js` — no build step and
no CDN. The key row (Esc, Tab, arrows, `^C`, `^D`, `^Z`, `^L`) exists for the same reason the screen
session has one: a touchscreen cannot send them, and a terminal without `^C` is a read-only log.

End to end this was verified against a throwaway `sshd` on port 2222 with its own host key and
`authorized_keys`, from a browser: a real PTY (`TERM=xterm-256color`), `tput cols` matching the
fitted terminal, live resize through `setWindow`, `^C` interrupting a `sleep`, and the three
failure paths — unknown device (404 on the upgrade), unreadable `keyFile`, and a mismatched pinned
fingerprint — each arriving as a sentence in the terminal rather than a silent close.

## Clipboard

Two buttons in the session HUD, **Send** and **Get**, rather than a background sync. That is not
timidity: a browser will only read or write the clipboard on a user gesture, and a silent sync
would also hand whatever you copied to whoever is sitting at the other machine.

- **Agent devices:** the browser asks (`clip-get`) and the agent answers; sending is `clip-set`.
  `agent/clipboard.py` shells out to `wl-copy` / `wl-paste` on Wayland and `xclip` on X11 —
  no pure-Python path exists for Wayland, where the protocol requires a client with a surface.
  Deliberately request/response, not `wl-paste --watch`: a watcher means a loop to break (the value
  you just set comes back as a change) and a stream of the other person's clipboard while they work.
  Text only, capped at 256 KB.
- **RDP devices:** Guacamole has carried the clipboard both ways since forever; this end simply
  never wired it. `gc.onclipboard` in, `createClipboardStream` out. RDP pushes on change rather than
  on request, so **Get** hands over whatever last arrived, and says so when nothing has.

When the browser refuses to write to the clipboard — no permission, an unfocused document, Safari —
the text is shown in a prompt instead of vanishing.

Verified end to end on the agent path, through the gateway and from a browser: text typed here
landed on the machine's clipboard, and the machine's clipboard came back. The RDP path is wired but
unverified — the Windows box was off.

## Files

The module opens on one **Devices** view: a card per machine, each carrying **Screen**, **Shell**
and **Files** with their own reachability (the screen and sshd are probed separately). There are
no per-verb tabs any more — the card is the machine and the buttons are what you can do to it.

**Files** lists that machine's filesystem over SFTP, opening where ssh drops you rather than at
`/`. One interaction model on every screen: a click or tap on a folder opens it; a tap on a file
toggles it, a mouse click selects it (ctrl/shift extend), double-click opens it in a tab; the
checkbox always toggles; `⋮` (or right-click) is every action for one row. A selection raises an
action bar — Download, Move, Copy, Rename, Delete. Move and Copy are cut-and-paste: pick, walk to
the destination, Paste. Upload files or a whole folder (button, or drag and drop onto the list),
with per-file progress, speed, cancel (which removes the partial file) and retry; name clashes ask
Replace / Skip first. Downloads go to the browser's own download manager; a folder or a
multi-selection comes down as one `.tar`. Uploads stream through the gateway, so a 4 GB video
never sits in memory on either end.

```
GET  /api/devices/:id/fs?path=           one directory, dirs first
GET  /api/devices/:id/fs/stat?path=      one entry
GET  /api/devices/:id/fs/download?path=[&inline=1]   Range supported; inline opens in a tab
GET  /api/devices/:id/fs/archive?dir=&name=…         entries of one folder as a .tar (tar on the device)
PUT  /api/devices/:id/fs/upload?path=&offset=   raw body; offset resumes a partial upload
POST /api/devices/:id/fs/mkdir {path, parents?} | /move | /copy (cp -a on the device) | /delete
```

Deletes never imply recursion: a directory with anything in it is refused with a count of what is
inside, and only a `recursive` delete removes it. SFTP v3 reports "not empty" as a bare `Failure`,
which tells nobody anything, so the service looks before it refuses.

There is no path confinement, deliberately. The point is the whole machine, and the console's auth
gates are already the boundary for something strictly more powerful: this module injects input into
the desktop.

Verified against the same throwaway sshd and from the browser: a 100 KB round trip byte-identical
by SHA-256, a ranged request returning exactly the asked-for bytes, an interrupted upload resumed
from an offset and matching the original, a 404 for a missing file, a 403 for a directory that is
not readable, and a 409 naming the device for a machine with no `ssh` block.

## Typing from a phone

Tap **KEYBOARD** in the controls bar to raise your phone's on-screen keyboard.

This needs more than it sounds like. A phone only shows its keyboard when a
real text field takes focus, and this screen had none — the stage is a canvas,
and tapping it sends a remote click. So the module carries an invisible (but
genuinely focusable) `<textarea>`: focusing it is what raises the keyboard,
everything typed into it is translated and forwarded, and its value is cleared
on every keystroke so it never accumulates.

Soft keyboards also cannot be read the way a physical one can. Android reports
`KeyboardEvent.code` as `Unidentified` and `keyCode` as 229 for every letter,
so key events alone tell you nothing — the text has to be read from
`beforeinput` and mapped back to keycodes. Both paths are wired at once, so a
phone with a Bluetooth keyboard attached still works normally.

The strip above the keyboard carries what no phone keyboard offers: Ctrl, Alt,
Shift, Super, Esc, Tab, arrows and Delete. The modifiers **latch** — you cannot
hold Ctrl and tap C at the same time on a touchscreen — and release themselves
after the next key, so Ctrl+C is one gesture rather than a mode you have to
remember to leave.

