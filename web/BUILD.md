# The library in a page

The landing page of oma.ooo runs the shell itself. Two files in `site/play/` do it, and both are
checked in so the site deploys without a toolchain:

- `oma.wasm`: the shell, built for WebAssembly and made pausable.
- `oma.js`: this folder, bundled. `runtime.ts` runs the program; `terminal.ts` is what the reader sees.

Files live in memory, one library per boot. Nothing leaves the page. The librarian and the dreamer do
not run in this build (a page has no threads), so the library is quiet between commands.

## Rebuilding `site/play/oma.js`

```sh
cd web
npm install
npm run build
```

## Rebuilding `site/play/oma.wasm`

```sh
# in the repository root
rustup target add wasm32-wasip1
cargo build --release --target wasm32-wasip1

# make the two blocking system calls pausable (Binaryen; `npm i binaryen` provides wasm-opt)
npx wasm-opt target/wasm32-wasip1/release/oma.wasm \
  --asyncify \
  --pass-arg=asyncify-imports@wasi_snapshot_preview1.fd_read,wasi_snapshot_preview1.poll_oneoff \
  -O2 -o site/play/oma.wasm
```

The two imports named above are the ones `runtime.ts` answers with a Promise: reading a line, and
sleeping. If the shell starts blocking on another call, add it to both.

Current build: commit `dbcebbb` (the source `main` still has), Rust 1.95, 532,772 bytes. The same file
runs in the ΦΜΛ case study on nedkarlovich.com.
