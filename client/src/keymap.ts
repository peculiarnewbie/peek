// What a key pressed here becomes on the host: key remaps (one key for
// another), then shortcut remaps (one combination for another). Nothing is
// remapped unless the user set it up (Settings, Keyboard).
//
// Modifiers that start a shortcut remap are held back until something else
// happens: Cmd+C can become Ctrl+C without the host ever seeing Cmd (as
// Super, it would open a launcher on release). Pressed and released alone,
// such a modifier goes to the host as a tap.
import { MOD_OF, type Mod } from './keynames';

/** One key for another, by `KeyboardEvent.code`. */
export interface KeyRule { from: string; to: string }
export interface Combo { mods: Mod[]; key: string }
/** One combination for another. `from` is matched after key remaps. */
export interface ShortcutRule { from: Combo; to: Combo }

/** What became of a key event. 'browser': not for the host (a shortcut of
 *  this browser, say); leave it alone. 'host': sent, or kept back for now. */
export type Outcome = 'browser' | 'host';

/** The left-hand key of each modifier, for modifiers a shortcut remap adds. */
const LEFT: Record<Mod, string> = { ctrl: 'ControlLeft', alt: 'AltLeft', shift: 'ShiftLeft', meta: 'MetaLeft' };

type Held =
  /** A modifier. 'local': stays in this browser (Cmd outside fullscreen).
   *  'waiting': held back until something else happens. 'sent': down on the
   *  host. 'used': a shortcut remap replaced it; up on the host. */
  | { mod: Mod; code: string; state: 'local' | 'waiting' | 'sent' | 'used' }
  /** Any other key, and what was pressed on the host for it. */
  | { mod?: undefined; code: string; via: 'browser' | 'sent' | 'shortcut'; added: string[] };

const same = (a: readonly Mod[], b: ReadonlySet<Mod>) => a.length === b.size && a.every(m => b.has(m));

/** `out(code, down)` presses or releases a key on the host. `mac`: this
 *  browser runs on a Mac, which sends no key-up for a key let go while Cmd
 *  is down. */
export function createKeymap(out: (code: string, down: boolean) => void, mac = false) {
  let keyRules = new Map<string, string>();
  let shortcuts: ShortcutRule[] = [];
  /** Modifiers some shortcut remap starts with: these are held back. */
  let waits = new Set<Mod>();
  /** By the code pressed here. */
  const held = new Map<string, Held>();

  /** Held-back modifiers go down on the host, before whatever comes next. */
  function flush() {
    for (const h of held.values()) {
      if (h.mod && (h.state === 'waiting' || h.state === 'used')) { out(h.code, true); h.state = 'sent'; }
    }
  }

  function letGo(h: Held & { mod?: undefined }): Outcome {
    if (h.via === 'browser') return 'browser';
    out(h.code, false);
    for (const a of [...h.added].reverse()) out(a, false);
    return 'host';
  }

  /** `local`: whether a modifier key pressed here stays in this browser
   *  (asked only of keys no remap applies to). */
  function down(code: string, repeat: boolean, local: (code: string) => boolean): Outcome {
    const h = held.get(code);
    // The browser repeating a held key. (A modifier pressed again without a
    // key-up stays as it is: let go and pressed again, it would be a tap.)
    if (h && (repeat || h.mod)) {
      if (h.mod) return 'host';
      if (h.via === 'browser') return 'browser';
      out(h.code, true);
      return 'host';
    }
    // Pressed again without a key-up in between: the key-up was lost.
    if (h) up(code);
    const mapped = keyRules.get(code) ?? code;
    const mod = MOD_OF[mapped];
    if (mod) {
      // A modifier a shortcut remap pressed for the key held now: it is this key's from here on.
      for (const k of held.values()) {
        const i = k.mod ? -1 : k.added.indexOf(mapped);
        if (i >= 0 && !k.mod) { k.added.splice(i, 1); held.set(code, { mod, code: mapped, state: 'sent' }); return 'host'; }
      }
      const state = mapped === code && local(code) ? 'local' : waits.has(mod) ? 'waiting' : 'sent';
      if (state === 'sent') out(mapped, true);
      held.set(code, { mod, code: mapped, state });
      return 'host';
    }
    const mods = new Set<Mod>();
    let localMod = false;
    for (const k of held.values()) if (k.mod) { mods.add(k.mod); if (k.state === 'local') localMod = true; }
    const rule = shortcuts.find(r => r.from.key === mapped && same(r.from.mods, mods));
    if (rule) {
      // The host gets exactly the modifiers the rule asks for.
      const want = new Set(rule.to.mods);
      const isDown = new Set<Mod>();
      for (const k of held.values()) {
        if (!k.mod) continue;
        if (k.state === 'sent' && !want.has(k.mod)) { out(k.code, false); k.state = 'used'; }
        else if (k.state === 'waiting') k.state = 'used';
        if (k.state === 'sent') isDown.add(k.mod);
      }
      const added = rule.to.mods.filter(m => !isDown.has(m)).map(m => LEFT[m]);
      for (const a of added) out(a, true);
      out(rule.to.key, true);
      held.set(code, { code: rule.to.key, via: 'shortcut', added });
      return 'host';
    }
    // A shortcut of this browser's (Cmd+R, Cmd+W): not for the host.
    if (localMod) { held.set(code, { code: mapped, via: 'browser', added: [] }); return 'browser'; }
    flush();
    out(mapped, true);
    held.set(code, { code: mapped, via: 'sent', added: [] });
    return 'host';
  }

  function up(code: string): Outcome {
    const h = held.get(code);
    held.delete(code);
    if (!h) {
      // Pressed before this page saw it (or before a reset): let go anyway.
      out(keyRules.get(code) ?? code, false);
      return 'host';
    }
    if (!h.mod) return letGo(h);
    if (h.state === 'waiting') { out(h.code, true); out(h.code, false); }
    else if (h.state === 'sent') out(h.code, false);
    // Keys let go while Cmd was down never said so: let go of them now.
    if (mac && MOD_OF[code] === 'meta') {
      for (const [c, k] of held) if (!k.mod) { held.delete(c); letGo(k); }
    }
    return 'host';
  }

  return {
    configure(keys: readonly KeyRule[], combos: readonly ShortcutRule[]) {
      keyRules = new Map(keys.map(r => [r.from, r.to]));
      const one = (c: Combo): Combo => ({ mods: [...new Set(c.mods)], key: c.key });
      shortcuts = combos.map(r => ({ from: one(r.from), to: one(r.to) }));
      waits = new Set(combos.flatMap(r => r.from.mods));
    },
    down,
    up,
    /** A click or the wheel: held-back modifiers apply to it (Super+drag). */
    flush,
    /** Forget everything held: the host has been told to let go of all keys. */
    reset() { held.clear(); },
  };
}

export type Keymap = ReturnType<typeof createKeymap>;
