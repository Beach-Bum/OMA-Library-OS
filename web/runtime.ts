// Runs the ΦΜΛ shell (the real Rust program, compiled to WebAssembly) in a page.
//
// The program is an ordinary terminal program: it prints, then blocks on a
// line of input. A browser cannot block, so the build is passed through
// Binaryen's Asyncify, which lets the program be paused inside a system call
// and resumed later. Two calls pause it: reading standard input (until the
// visitor presses enter) and sleeping (a margin's `wait`).
//
// Files live in memory, one library per boot. Nothing leaves the page.

import { WASI, ConsoleStdout, PreopenDirectory, File, OpenFile, WASIProcExit } from '@bjorn3/browser_wasi_shim';

const PAGE = 65536;
const ASYNCIFY_PAGES = 16; // 1 MiB to save the call stack into while paused
const NORMAL = 0;
const UNWINDING = 1;
const REWINDING = 2;

export type OmaOptions = {
  wasm: BufferSource | WebAssembly.Module;
  /** Called with each piece of output, as it is written. */
  onOutput: (text: string) => void;
  /** Resolves with the next line typed, or null to end input. */
  readLine: () => Promise<string | null>;
  /** The longest a single `wait` in a margin may pause the page. */
  maxWaitMs?: number;
};

type Exports = {
  memory: WebAssembly.Memory;
  _start(): void;
  asyncify_get_state(): number;
  asyncify_start_unwind(addr: number): void;
  asyncify_stop_unwind(): void;
  asyncify_start_rewind(addr: number): void;
  asyncify_stop_rewind(): void;
};

type Import = (...args: number[]) => number | Promise<number>;

/** Runs the shell until it exits. Resolves with its exit code. */
export async function runOma({ wasm, onOutput, readLine, maxWaitMs = 10_000 }: OmaOptions): Promise<number> {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const encoder = new TextEncoder();
  const out = new ConsoleStdout((bytes) => onOutput(decoder.decode(bytes, { stream: true })));

  const wasi = new WASI(
    ['oma'],
    ['OMA_ROOT=/library', 'HOME=/', 'USER=reader'],
    [new OpenFile(new File([])), out, out, new PreopenDirectory('/', new Map())],
    { debug: false },
  );

  let ex!: Exports;
  const view = () => new DataView(ex.memory.buffer);

  // ── Asyncify plumbing ──────────────────────────────────────────────
  let dataAddr = 0;
  let pending: Promise<number> | null = null;
  let resumeValue = 0;

  function ensureAsyncifyBuffer() {
    if (dataAddr) return;
    // Grown lazily, at the first pause: by then the program's own allocator
    // has claimed the memory it started with and will not hand these pages out.
    dataAddr = ex.memory.grow(ASYNCIFY_PAGES) * PAGE;
    view().setUint32(dataAddr + 4, dataAddr + ASYNCIFY_PAGES * PAGE, true);
  }

  /** Wraps an import that may return a Promise, pausing the program until it settles. */
  function pausable(fn: Import) {
    return (...args: number[]): number => {
      if (ex.asyncify_get_state() === REWINDING) {
        ex.asyncify_stop_rewind();
        return resumeValue;
      }
      const result = fn(...args);
      if (!(result instanceof Promise)) return result;
      ensureAsyncifyBuffer();
      // The saved stack is written from the start of the buffer each time.
      view().setUint32(dataAddr, dataAddr + 8, true);
      pending = result;
      ex.asyncify_start_unwind(dataAddr);
      return 0;
    };
  }

  // ── The two calls that pause ───────────────────────────────────────
  let typed = new Uint8Array(0);
  let inputEnded = false;
  const readInto = wasi.wasiImport.fd_read as Import;

  const fd_read: Import = (fd, iovsPtr, iovsLen, nreadPtr) => {
    if (fd !== 0) return readInto(fd, iovsPtr, iovsLen, nreadPtr);
    return (async () => {
      if (typed.length === 0 && !inputEnded) {
        const line = await readLine();
        if (line === null) inputEnded = true;
        else typed = encoder.encode(line + '\n');
      }
      // Fetched after the await: growing memory replaces the buffer.
      const v = view();
      const bytes = new Uint8Array(ex.memory.buffer);
      let written = 0;
      for (let i = 0; i < iovsLen && typed.length > 0; i++) {
        const buf = v.getUint32(iovsPtr + i * 8, true);
        const len = v.getUint32(iovsPtr + i * 8 + 4, true);
        const chunk = typed.subarray(0, len);
        bytes.set(chunk, buf);
        typed = typed.subarray(chunk.length);
        written += chunk.length;
      }
      v.setUint32(nreadPtr, written, true);
      return 0;
    })();
  };

  const poll_oneoff: Import = (inPtr, outPtr, nsubscriptions, neventsPtr) => {
    const v = view();
    const CLOCK = 0;
    if (nsubscriptions !== 1 || v.getUint8(inPtr + 8) !== CLOCK) return 58; // ENOTSUP
    const userdata = v.getBigUint64(inPtr, true);
    const nanos = v.getBigUint64(inPtr + 24, true);
    const ms = Math.min(Number(nanos / 1_000_000n), maxWaitMs);
    return new Promise<void>((resolve) => setTimeout(resolve, ms)).then(() => {
      const after = view();
      after.setBigUint64(outPtr, userdata, true);
      after.setUint16(outPtr + 8, 0, true); // no error
      after.setUint8(outPtr + 10, CLOCK);
      after.setUint32(neventsPtr, 1, true);
      return 0;
    });
  };

  // ── Run ────────────────────────────────────────────────────────────
  const imports = {
    wasi_snapshot_preview1: {
      ...wasi.wasiImport,
      fd_read: pausable(fd_read),
      poll_oneoff: pausable(poll_oneoff),
    },
  };
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
  const instance = await WebAssembly.instantiate(module, imports);
  ex = instance.exports as unknown as Exports;
  // The library reads the program's memory through this.
  (wasi as unknown as { inst: WebAssembly.Instance }).inst = instance;

  try {
    ex._start();
    while (ex.asyncify_get_state() === UNWINDING) {
      ex.asyncify_stop_unwind();
      resumeValue = await pending!;
      ex.asyncify_start_rewind(dataAddr);
      ex._start();
    }
    if (ex.asyncify_get_state() !== NORMAL) throw new Error('the program stopped mid-pause');
    return 0;
  } catch (e) {
    if (e instanceof WASIProcExit) return e.code;
    throw e;
  }
}
