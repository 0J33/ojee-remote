/* ============================================================
   ojee-remote — the bits of ojee-ui3 every page here shares.

   Inside the console the shell already loads ojee-ui3.css and
   inlines icons3.svg; standalone, public/index.html does. Either
   way the JS half (sheets, segmented controls) is imported from
   whichever copy answers first: the console's at /ojee-ui3.js,
   else this module's vendored one beside its own base.

   Icons are ojee-ui3's line icons (`<svg class="i">`), not the
   console's v1/v2 `.ic` helper, which fills paths.
   ============================================================ */

let ui3 = null;

/** ojee-ui3.js, or null if no copy can be loaded (pages still work without it). */
export function loadUi3(base = '') {
  if (!ui3) {
    ui3 = (async () => {
      for (const u of ['/ojee-ui3.js', `${base}/ojee-ui3.js`]) {
        try { return await import(u); } catch { /* next */ }
      }
      return null;
    })();
  }
  return ui3;
}

/** One icon from the sprite. cls: '' | 's' (14) | 'l' (18) | 'xl' (24). */
export const ic = (name, cls = '') =>
  `<svg class="i${cls ? ` ${cls}` : ''}" aria-hidden="true"><use href="#${name}"/></svg>`;

/**
 * The few glyphs this module needs that icons3.svg does not carry, drawn in
 * its language (24 grid, 1.75 stroke, round caps) so they sit beside it.
 * They go in a sprite of their own: <use href="#id"> resolves across every
 * svg in the document.
 */
const EXTRA = {
  'i-folderAdd': '<path d="M12 10v6M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  'i-folderUp': '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><path d="M12 10v6M9 13l3-3 3 3"/>',
  'i-mouse': '<rect x="5" y="2" width="14" height="20" rx="7"/><path d="M12 6v4"/>',
  'i-scrollUp': '<path d="m18 15-6-6-6 6"/>',
  'i-scrollDown': '<path d="m6 9 6 6 6-6"/>',
  'i-handle': '<path d="m7 10 5 5 5-5"/>',
  'i-check2': '<path d="M20 6 9 17l-5-5"/>',
};

export function ensureIcons() {
  if (document.getElementById('rm-sprite')) return;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.id = 'rm-sprite';
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden');
  for (const [id, paths] of Object.entries(EXTRA)) {
    if (document.getElementById(id)) continue;
    const s = document.createElementNS(ns, 'symbol');
    s.id = id;
    s.setAttribute('viewBox', '0 0 24 24');
    for (const [k, v] of Object.entries({ fill: 'none', stroke: 'currentColor', 'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) s.setAttribute(k, v);
    s.innerHTML = paths;
    svg.appendChild(s);
  }
  document.body.appendChild(svg);
}

/**
 * The page owns the viewport while it is open: the document behind must not
 * scroll or rubber-band (iOS hands a scroll that starts on a fixed layer to
 * whatever is underneath). Counted, so a session opened from another one
 * releases in order.
 */
let takeovers = 0;
export function takeover(on) {
  takeovers = Math.max(0, takeovers + (on ? 1 : -1));
  document.documentElement.classList.toggle('rx-open', takeovers > 0);
}

/**
 * A question in an ojee-ui3 sheet (bottom sheet on a phone, side sheet on a
 * desktop). Resolves with the chosen action's value, or null when dismissed.
 * Falls back to the console's modal when ojee-ui3.js is not reachable.
 *
 * @param {object} ctx  module context (for the modal fallback)
 * @param {object} o    { title, sub, body: string|Node, actions: [{label, value, variant}], onOpen(sheet) }
 */
export async function ask(ctx, { title, sub = '', body, actions, onOpen, width = 440 }) {
  const u = await loadUi3(ctx.base);
  if (!u?.openSheet) {
    const p = ctx.modal({ title, body, actions });
    onOpen?.(null);
    return p;
  }
  const s = u.openSheet({ title, sub, body, actions, width });
  s.el.classList.add('rx-sheet');
  onOpen?.(s);
  return s.done;
}
