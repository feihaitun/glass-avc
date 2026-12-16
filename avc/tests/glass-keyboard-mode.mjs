// node --test tests/glass-keyboard-mode.mjs
// Exercise the actual keyboard state machine without a phone or a host connection.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = process.env.AVC_GLASS_SRC || fileURLToPath(new URL('../../', import.meta.url));
const moduleText = readFileSync(join(root, 'web/keybar.js'), 'utf8')
  .replace(/^import '.\/vendor\/[^']+';$/gm, '')
  .replace('export function createKeyBar', 'function createKeyBar');

function viewer(pref) {
  let saved = pref, id = 0, now = 0;
  const timers = new Map(), elements = [], watches = [], keys = [];
  function later(fn, ms) {
    timers.set(++id, { fn, at: now + ms });
    return id;
  }
  function advance(ms) {
    const until = now + ms;
    while (timers.size) {
      const [next, event] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (event.at > until) break;
      timers.delete(next);
      now = event.at;
      event.fn();
    }
    now = until;
  }
  function element(type) {
    const classes = new Set(), target = new EventTarget();
    Object.assign(target, {
      style: {}, append() {}, setAttribute() {},
      classList: {
        contains: k => classes.has(k), remove: k => classes.delete(k), add: k => classes.add(k),
        toggle: (k, on) => on ? classes.add(k) : classes.delete(k),
      },
      matches: selector => selector.split(', ').includes(type),
      fire: name => target.dispatchEvent(new Event(name)),
      focus() {
        if (document.activeElement === target) return;
        document.activeElement?.blur();
        document.activeElement = target;
        target.fire('focus');
      },
      blur() {
        if (document.activeElement !== target) return;
        document.activeElement = null;
        target.fire('blur');
      },
    });
    Object.defineProperty(target, 'className', {
      set(value) { classes.clear(); for (const k of value.split(' ')) classes.add(k); },
    });
    elements.push(target);
    return target;
  }
  const document = Object.assign(element(), { createElement: element, body: element(), hidden: false });
  const vv = Object.assign(element(), { height: 800, offsetTop: 0 });
  const create = runInNewContext(moduleText + '\ncreateKeyBar', {
    window: { visualViewport: vv }, document, innerHeight: 800, addEventListener() {},
    setTimeout: later, clearTimeout: n => timers.delete(n), requestAnimationFrame: fn => later(fn, 16),
  });
  const sink = element('textarea'), screens = element();
  const keyboard = create({
    keySink: sink, screens, K: { ArrowLeft: 'left' }, sendCombo: combo => keys.push(...combo),
    watch: on => watches.push(on),
    storage: fn => fn({
      getItem: k => k === 'glass.autoKeyboard' ? saved : null,
      setItem(k, v) { assert.equal(k, 'glass.autoKeyboard'); saved = v; },
    }),
  });
  keyboard.connected(true);
  return {
    keyboard, watches, keys, sink, document, advance, saved: () => saved,
    button: title => elements.find(e => e.title === title),
    chip: elements.find(e => e.id === 'key-chip'),
    visible: id => !elements.find(e => e.id === id).classList.contains('hidden'),
    tap() { screens.fire('pointerdown'); screens.fire('touchend'); },
    focused: () => document.activeElement === sink,
    background(on) { document.hidden = on; document.fire('visibilitychange'); },
    viewport(h) { vv.height = h; vv.fire('resize'); advance(16); },
  };
}

test('off by default, explicit mode changes persist, reload does not summon a keyboard', () => {
  const v = viewer();
  assert.equal(v.keyboard.auto, false);
  v.tap();
  v.keyboard.textFocus(true);
  assert.equal(v.focused(), false);
  assert.equal(v.keyboard.toggleMode(), true);
  assert.equal(v.focused(), true);
  assert.equal(v.sink.inputMode, '');
  const restored = viewer(v.saved());
  assert.equal(restored.keyboard.auto, true);
  assert.equal(restored.focused(), false);
  assert.equal(v.keyboard.toggleMode(), false);
  assert.equal(v.focused(), false);
  assert.deepEqual(v.watches, [false, true, false]);
  assert.equal(viewer(v.saved()).keyboard.auto, false);
});

test('explicit off cancels a delayed chip, late host focus and repeat keys', () => {
  const v = viewer('1');
  v.tap();
  v.keyboard.textFocus(true);
  v.advance(550);
  v.button('Left').fire('pointerdown');
  v.keyboard.toggleMode();
  v.tap();
  v.keyboard.textFocus(true);
  v.advance(1000);
  assert.equal(v.visible('key-chip'), false);
  assert.equal(v.focused(), false);
  assert.equal(v.sink.inputMode, 'none');
  assert.deepEqual(v.keys, ['left']);
});

test('Hide keyboard keeps the mode on and a fresh tap asks about the same field again', () => {
  const v = viewer('1');
  v.tap();
  v.keyboard.textFocus(true);
  v.viewport(510);
  assert.equal(v.visible('key-bar'), true);
  v.button('Hide keyboard').fire('click');
  v.keyboard.textFocus(true);
  assert.equal(v.focused(), false);
  assert.equal(v.visible('key-bar'), false);
  assert.equal(v.keyboard.auto, true);
  v.viewport(800);
  v.tap();
  assert.deepEqual(v.watches, [true, true]);
  assert.equal(v.sink.inputMode, 'none');
  v.keyboard.textFocus(true);
  assert.equal(v.sink.inputMode, '');
  v.keyboard.textFocus(false);
  v.advance(750);
  assert.equal(v.sink.inputMode, 'none');
  assert.equal(v.visible('key-chip'), false);
});

for (const edge of ['background', 'permission', 'unsupported host']) {
  test(edge + ' clears active and pending UI until the next tap', () => {
    const v = viewer('1');
    const suspend = on => {
      if (edge === 'background') v.background(on);
      else if (edge === 'permission') v.keyboard.connected(!on);
      else v.keyboard.setHostTells(!on);
    };
    v.tap();
    v.keyboard.textFocus(true);
    v.advance(610);
    assert.equal(v.visible('key-chip'), true);
    suspend(true);
    assert.equal(v.visible('key-chip'), false);
    v.tap();
    assert.equal(v.focused(), false);
    suspend(false);
    v.keyboard.textFocus(true);
    v.advance(800);
    assert.equal(v.focused(), false);
    assert.equal(v.visible('key-chip'), false);
    assert.equal(v.keyboard.auto, true);
    v.tap();
    v.keyboard.textFocus(true);
    assert.equal(v.sink.inputMode, '');
  });
}

test('floating IME input cancels the hint, local drafts keep their focus', () => {
  const v = viewer('1');
  v.tap();
  v.keyboard.textFocus(true);
  v.sink.fire('compositionstart');
  v.advance(1000);
  assert.equal(v.visible('key-chip'), false);
  const draft = v.document.createElement('textarea');
  draft.focus();
  v.keyboard.textFocus(true);
  v.advance(1000);
  assert.equal(v.visible('key-chip'), false);
  v.keyboard.toggleMode();
  assert.equal(v.document.activeElement, draft);
});

test('a system blur cancels pending focus until the next tap, including a late chip click', () => {
  const v = viewer();
  v.keyboard.toggleMode();
  v.keyboard.textFocus(true);
  v.advance(620);
  assert.equal(v.visible('key-chip'), true);
  v.sink.blur();
  v.keyboard.textFocus(true);
  v.chip.fire('click');
  v.advance(800);
  assert.equal(v.focused(), false);
  assert.equal(v.visible('key-chip'), false);
  assert.equal(v.keyboard.auto, true);
  v.tap();
  v.keyboard.textFocus(true);
  assert.equal(v.sink.inputMode, '');
});
