/* ============================================================
   The session's HUD, ported from rdp.ojee.net's index.html.

   Two floating overlays over a full-bleed remote screen, which is
   the layout that made the original usable on a phone: the desktop
   gets the entire viewport and the controls sit on top of it,
   dismissable.

   Every control here exists because a touchscreen cannot do what a
   mouse and keyboard can:

     L / M / R      a phone has no right mouse button
     Scroll ↑ ↓     wheel notches at the cursor; hold to keep scrolling
     Ctrl Alt ⇧ ⌘   you cannot hold a modifier and tap a letter
     ⌃⌥⌦            Ctrl+Alt+Del is unreachable any other way
     the key row    Esc, Tab, arrows, Home/End, PgUp/PgDn, F1–F12
     ⌨              raises the OS keyboard for typing text
     Clip Send/Get  the clipboard both ways; a browser only allows it
                    from a click, so it is a button rather than a sync

   Ids are prefixed rd- so the session can be scoped to its own
   root and mounted inside the console shell rather than owning
   the document.

   Hidden, the controls leave one thing behind: a small handle at
   the top edge (44px to the finger, under the notch's safe area),
   because a touchscreen has no hover and no keyboard shortcut to
   bring them back. A three-finger tap or a swipe down from the top
   edge does the same; Ctrl+Alt+Shift+H on a keyboard.
   ============================================================ */

import { ic } from './ui3.js';

export const HUD_SHORTCUT = 'Ctrl+Alt+Shift+H';

export function hudMarkup() {
  const keys = [
    // Text, not glyphs: Geist Mono has no ⌫ / ⏎ / ⌦, so those rendered as
    // tofu boxes. Arrows exist in the face and stay.
    ['Escape', 'Esc'], ['Tab', 'Tab'], ['ArrowUp', '↑'], ['ArrowDown', '↓'],
    ['ArrowLeft', '←'], ['ArrowRight', '→'], ['Backspace', 'Bksp'], ['Enter', 'Enter'],
    ['Delete', 'Del'], ['Home', 'Home'], ['End', 'End'], ['PageUp', 'PgUp'], ['PageDown', 'PgDn'],
  ];
  const fkeys = Array.from({ length: 12 }, (_, i) => `F${i + 1}`);
  const key = (k, lbl, label = '') =>
    `<button type="button" class="rk" data-key="${k}"${label ? ` aria-label="${label}"` : ''}>${lbl}</button>`;

  return `
  <div class="rs" data-hud="shown">
    <div id="rd-screen" class="rs-screen" tabindex="-1"></div>

    <header id="rd-hud-top" class="rs-hud rs-top" aria-label="Session controls">
      <button type="button" id="rd-exit" class="ib rs-back" title="Leave the session" aria-label="Leave the session">${ic('i-back', 'l')}</button>
      <div class="rs-id">
        <span class="rs-name" id="rd-name">Screen</span>
        <span id="rd-status" class="rs-status" data-kind="info" aria-live="polite"><span class="dot live"></span><span class="rs-status-t">connecting…</span></span>
      </div>

      <div class="rs-ctrls">
        <div class="rs-grp" id="rd-devices-group" hidden>
          <span class="rs-lbl">Device</span>
          <div class="seg sm" id="rd-devices" data-seg="rd-dev"></div>
        </div>
        <div class="rs-grp" id="rd-monitors-group" hidden>
          <span class="rs-lbl">Monitor</span>
          <div class="seg sm" id="rd-monitors" data-seg="rd-mon"></div>
          <span id="rd-reshare-slot"></span>
        </div>
        <div class="rs-grp">
          <span class="rs-lbl">View</span>
          <div class="seg sm" id="rd-fit" data-seg="rd-fit">
            <span class="ind"></span>
            <button type="button" data-fit="contain" aria-pressed="true" title="Fit the desktop to this screen">Fit</button>
            <button type="button" data-fit="100" aria-pressed="false" title="One desktop pixel per screen pixel">1:1</button>
          </div>
        </div>
        <!-- Clipboard is two buttons, not a silent sync: a browser will only
             read or write the clipboard on a user gesture, and a background
             sync would also hand this machine's clipboard to whoever is
             sitting at the other one. -->
        <div class="rs-grp" id="rd-clip-group">
          <span class="rs-lbl">Clipboard</span>
          <button type="button" id="rd-clip-send" class="btn sm" title="Send this device's clipboard to the remote machine">${ic('i-upload', 's')}<span>Send</span></button>
          <button type="button" id="rd-clip-get" class="btn sm" title="Copy the remote machine's clipboard to this device">${ic('i-download', 's')}<span>Get</span></button>
        </div>
      </div>

      <button type="button" id="rd-hide" class="ib rs-hide" title="Hide controls (${HUD_SHORTCUT} or a three-finger tap)" aria-label="Hide controls">${ic('i-handle', 'l')}</button>
    </header>

    <section id="rd-hud-bottom" class="rs-hud rs-bot" aria-label="Keys and clicks">
      <div class="rs-fkeys" id="rd-fkeys" role="group" aria-label="Function keys" hidden>
        ${fkeys.map((k) => key(k, k)).join('')}
      </div>
      <div class="rs-keyrow" role="group" aria-label="Special keys">
        ${keys.map(([k, lbl]) => key(k, lbl, k === 'ArrowUp' ? 'Arrow up' : k === 'ArrowDown' ? 'Arrow down' : k === 'ArrowLeft' ? 'Arrow left' : k === 'ArrowRight' ? 'Arrow right' : '')).join('')}
        <button type="button" class="rk" id="rd-fn" aria-expanded="false" aria-controls="rd-fkeys">F1–12</button>
      </div>
      <div class="rs-actrow">
        <div class="rs-cell" role="group" aria-label="Modifier keys: tap once for the next key, twice to lock">
          <button type="button" class="rk rs-mod" data-mod="Control" aria-pressed="false">Ctrl</button>
          <button type="button" class="rk rs-mod" data-mod="Alt" aria-pressed="false">Alt</button>
          <button type="button" class="rk rs-mod" data-mod="Shift" aria-pressed="false">Shift</button>
          <button type="button" class="rk rs-mod" data-mod="Meta" aria-pressed="false">Super</button>
          <button type="button" class="rk rk-warn" id="rd-ctrlaltdel" title="Send Ctrl+Alt+Del">Ctrl·Alt·Del</button>
        </div>
        <div class="rs-cell" role="group" aria-label="Scroll at the pointer">
          <button type="button" class="rk rk-ic" id="rd-scroll-up" title="Scroll up at the pointer (hold to repeat)" aria-label="Scroll up">${ic('i-scrollUp')}</button>
          <button type="button" class="rk rk-ic" id="rd-scroll-down" title="Scroll down at the pointer (hold to repeat)" aria-label="Scroll down">${ic('i-scrollDown')}</button>
        </div>
        <div class="rs-cell" role="group" aria-label="Mouse buttons">
          <button type="button" class="rk" id="rd-click-left" aria-label="Left click">L</button>
          <button type="button" class="rk" id="rd-click-middle" aria-label="Middle click">M</button>
          <button type="button" class="rk" id="rd-click-right" aria-label="Right click">R</button>
        </div>
        <button type="button" class="rk rk-acc" id="rd-kbd" title="Type with this device's keyboard">${ic('i-keyboard')}<span>Type</span></button>
      </div>
    </section>

    <button type="button" id="rd-reveal" class="rs-handle" aria-label="Show controls"
            title="Show controls (${HUD_SHORTCUT}, a three-finger tap, or swipe down from the top edge)" tabindex="-1">
      <span class="rs-handle-pill">${ic('i-handle')}</span>
    </button>
  </div>`;
}
