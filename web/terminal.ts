// ΦΜΛ, playable on oma.ooo. This is the shell itself, compiled to WebAssembly,
// with a library that lives in memory until the page is closed. The page works
// without this file; with it, the door in the landing page opens.
//
// The markup it drives is in site/index.html (the element with id "oma").
// The WebAssembly file is fetched only when the reader opens the library.

import { runOma } from './runtime';

type Phase = 'closed' | 'loading' | 'open' | 'ended' | 'failed';

/** Words a first-time reader can press instead of typing. */
const TRY = ['browse', 'read garden', 'inspect garden', 'read the erosion', 'walk west wing', 'help'];

/** The longest scrollback kept, in characters. Older text is dropped from the top. */
const SCROLLBACK = 120_000;

// Escape sequences the shell may print. The page is not a terminal emulator:
// a clear-screen empties the scrollback and the rest are dropped.
const CLEAR = /\x1b\[[23]J/;
const ESCAPES = /\x1b\[[0-9;?]*[A-Za-z]/g;

const STATE: Record<Phase, string> = {
  closed: 'closed',
  loading: 'opening',
  open: 'running in this page',
  ended: 'the lights are out',
  failed: 'could not start',
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function mount(root: HTMLElement) {
  const wasmUrl = root.dataset.wasm ?? '/play/oma.wasm';
  const door = root.querySelector<HTMLElement>('.oma__door')!;
  const openButton = root.querySelector<HTMLButtonElement>('.oma__open')!;
  const state = root.querySelector<HTMLElement>('.oma__state')!;
  const bar = root.querySelector<HTMLElement>('.oma__bar')!;

  // ── The parts that exist only once the library is open ─────────────
  const again = el('button', 'oma__again', 'Start again');
  again.type = 'button';
  again.hidden = true;
  bar.append(again);

  const screen = el('div', 'oma__screen');
  const log = el('pre', 'oma__text');
  log.setAttribute('role', 'log');
  log.setAttribute('aria-live', 'polite');
  log.setAttribute('aria-label', "The library's replies");
  const note = el('p', 'oma__note');
  const line = el('form', 'oma__line');
  const promptEl = el('span', 'oma__prompt');
  const field = el('input', 'oma__field');
  field.setAttribute('aria-label', 'Type a command for the library');
  field.setAttribute('autocapitalize', 'none');
  field.setAttribute('autocorrect', 'off');
  field.setAttribute('autocomplete', 'off');
  field.setAttribute('enterkeyhint', 'send');
  field.spellcheck = false;
  line.append(promptEl, field);
  screen.append(log, note, line);

  const tryRow = el('div', 'oma__try');
  tryRow.append(el('span', '', 'Try'));
  const tryButtons = TRY.map((word) => {
    const button = el('button', '', word);
    button.type = 'button';
    button.addEventListener('click', () => send(word));
    tryRow.append(button);
    return button;
  });

  // ── State ──────────────────────────────────────────────────────────
  let phase: Phase = 'closed';
  let text = '';
  // Lines typed before the shell asked for one, and the shell's pending request.
  let typedAhead: string[] = [];
  let waiting: ((line: string | null) => void) | null = null;
  // Each boot gets a number, so output from a library that was closed is ignored.
  let boot = 0;
  const history: string[] = [];
  let historyAt = 0;
  let wasm: Promise<WebAssembly.Module> | null = null;

  function focus() {
    field.focus({ preventScroll: true });
  }

  function draw() {
    // The shell prints its prompt without a newline; the input sits on that line.
    const lastBreak = text.lastIndexOf('\n');
    log.textContent = text.slice(0, lastBreak + 1);
    promptEl.textContent = text.slice(lastBreak + 1);
    // Keep the newest line in view, inside the terminal only.
    screen.scrollTop = screen.scrollHeight;
  }

  function setPhase(next: Phase) {
    phase = next;
    state.textContent = STATE[next];
    again.hidden = next === 'closed' || next === 'loading';
    line.hidden = !(next === 'open' || next === 'ended');
    field.disabled = next !== 'open';
    for (const button of tryButtons) button.disabled = next !== 'open';
    note.hidden = !(next === 'loading' || next === 'failed');
    note.textContent =
      next === 'loading'
        ? 'Fetching the library (about half a megabyte).'
        : 'The library did not start in this browser. The download above runs everywhere.';
    draw();
    if (next === 'open') focus();
  }

  function print(chunk: string) {
    let next = text + chunk;
    const cleared = next.split(CLEAR);
    if (cleared.length > 1) next = cleared[cleared.length - 1];
    next = next.replace(ESCAPES, '');
    text = next.length > SCROLLBACK ? next.slice(next.indexOf('\n', next.length - SCROLLBACK) + 1) : next;
    draw();
  }

  function close() {
    boot += 1;
    typedAhead = [];
    waiting?.(null);
    waiting = null;
  }

  async function open() {
    close();
    const mine = boot;
    text = '';
    field.value = '';
    if (door.isConnected) door.replaceWith(screen, tryRow);
    setPhase('loading');
    try {
      // Compiled once; each "Start again" gets a fresh library from the same module.
      wasm ??= fetch(wasmUrl).then((r) => {
        if (!r.ok) throw new Error(`the library could not be fetched (${r.status})`);
        return r.arrayBuffer().then((bytes) => WebAssembly.compile(bytes));
      });
      const module = await wasm;
      if (boot !== mine) return;
      setPhase('open');
      await runOma({
        wasm: module,
        onOutput: (chunk) => {
          if (boot === mine) print(chunk);
        },
        readLine: () =>
          new Promise((resolve) => {
            if (boot !== mine) return resolve(null);
            const ahead = typedAhead.shift();
            if (ahead !== undefined) return resolve(ahead);
            waiting = resolve;
          }),
      });
      if (boot === mine) setPhase('ended');
    } catch (error) {
      console.error('ΦΜΛ stopped', error);
      wasm = null;
      if (boot === mine) setPhase('failed');
    }
  }

  function send(entry: string) {
    if (phase !== 'open') return;
    print(entry + '\n');
    if (entry.trim()) {
      history.push(entry);
      historyAt = history.length;
    }
    field.value = '';
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(entry);
    } else {
      typedAhead.push(entry);
    }
    focus();
  }

  function recall(step: number) {
    historyAt = Math.min(Math.max(historyAt + step, 0), history.length);
    field.value = history[historyAt] ?? '';
  }

  // ── Wiring ─────────────────────────────────────────────────────────
  openButton.addEventListener('click', open);
  again.addEventListener('click', open);
  line.addEventListener('submit', (event) => {
    event.preventDefault();
    send(field.value);
  });
  field.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      recall(-1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      recall(1);
    }
  });
  screen.addEventListener('click', () => {
    // A click focuses the input, unless the reader is selecting text to copy.
    if (!window.getSelection()?.toString()) focus();
  });

  // The door is shut in the markup until this file has loaded.
  openButton.disabled = false;
  root.classList.add('oma--ready');
}

const root = document.getElementById('oma');
if (root) mount(root);
