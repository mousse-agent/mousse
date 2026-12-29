# Third-party notices

Mousse includes code adapted from the projects below. Each adapted file says so in its header.

## pi-ai

Adapted from `@earendil-works/pi-ai` 1.4.0 (MIT, declared in its `package.json`; author Mario Zechner), `dist/auth/oauth/openai-chatgpt.js` and `dist/auth/oauth/pkce.js`:

- `src/mms/harness/chatgpt/oauth.ts`, `pkce.ts` and `tokens.ts`: the Sign in with ChatGPT authorize request, the local callback server, the race between the browser callback and a pasted redirect, and PKCE.

Adapted from `@earendil-works/pi-ai` 0.85.1 (MIT, same author), `dist/types.d.ts` and `dist/utils/diagnostics.d.ts`:

- `src/shared/transcript.ts`: the message, content-block, tool-call and usage types, kept as the shape of Mousse's stored transcript.

```
MIT License

Copyright (c) Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## micromark-extension-math

Adapted from micromark-extension-math 3.1.0:

- `src/renderer/markdown/math/math-flow.ts`, `math-text.ts` and `syntax.ts`: the tokenizers for math blocks and inline math, extended with `\(…\)` and `\[…\]` delimiters and rules that keep prices and shell variables as text.

```
(The MIT License)

Copyright (c) 2020 Titus Wormer <tituswormer@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## micromark-extension-gfm-table

Adapted from micromark-extension-gfm-table 2.1.2:

- `src/renderer/markdown/math/math-table.ts`: the GFM table tokenizer, changed so a formula inside a cell keeps its pipes.

```
(The MIT License)

Copyright (c) Titus Wormer <tituswormer@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## Cursor SDK

`@cursor/sdk` and its platform packages (`@cursor/sdk-<platform>-<arch>`, which carry `rg` and the
Cursor sandbox helper) ship with Mousse unmodified. They are proprietary and used under Cursor's
terms (`node_modules/@cursor/sdk/LICENSE.md`). Mousse loads them only in its Cursor host process.

## ssh2 (the SSH endpoint)

Mousse answers an editor's SSH connection itself (`src/mms/net/editor/endpoint/`), using `ssh2` 1.17.0 in server mode. It ships unmodified, pinned to that exact version, and Mousse ships none of its optional native add-ons (`cpu-features`, `buildcheck`, `nan` and the `sshcrypto` binding): the packaging excludes them, and `ssh2` falls back to Node's own crypto without them. `ssh2` has an install script that would build `sshcrypto` wherever a compiler is found; this repository allows install scripts only for `node-pty` (`allowScripts` in `package.json`), so it does not run here, and a built copy would be left out of the package by the exclusions in any case.

| Package | Licence | Copyright |
| --- | --- | --- |
| `ssh2` 1.17.0 | MIT | Brian White |
| `asn1` 0.2.6 | MIT | Mark Cavage |
| `bcrypt-pbkdf` 1.0.2 | BSD-3-Clause | Niels Provos, Ted Unangst, Joyent Inc |
| `tweetnacl` 0.14.5 | Unlicense (public domain) | none |
| `safer-buffer` 2.1.2 | MIT | Nikita Skovoroda |

`node-pty` (MIT; Christopher Jeffrey, Daniel Imms and Microsoft Corporation) already ships with Mousse for terminals; the endpoint also uses it for the pseudo-terminal of an editor's shell.

The full licence text of each package is in its folder under `node_modules` and is included in every build.

## windows-sys and the Rust standard library (the Windows SSH helper and bot command runner)

The Windows package carries `resources\editor-ssh\sshd.exe`, built from `native/sshd-helper`, and `resources\bot-runner\mousse-bot-run.exe`, built from `native/bot-runner` (both Mousse's own code, in Rust). Each program links the Rust standard library and these crates, unmodified and pinned in its `Cargo.lock`. Each is offered under MIT or Apache-2.0, and Mousse uses them under MIT.

| Crate | Licence | Copyright |
| --- | --- | --- |
| `windows-sys` 0.60.2 | MIT or Apache-2.0 | Microsoft Corporation |
| `windows-targets` 0.53.5 | MIT or Apache-2.0 | Microsoft Corporation |
| `windows_x86_64_msvc` 0.53.1 and `windows_x86_64_gnu` 0.53.1 | MIT or Apache-2.0 | Microsoft Corporation |
| `windows-link` 0.2.1 | MIT or Apache-2.0 | Microsoft Corporation |
| Rust standard library (`std`, `core`, `alloc`) | MIT or Apache-2.0 | The Rust Project Developers |

```
MIT License

Copyright (c) Microsoft Corporation.
Copyright (c) The Rust Project Developers.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## bubblewrap, socat and libcap (bots' command sandbox on Linux and WSL 2)

The Linux app and CLI carry `resources/sandbox-helpers`, built by `scripts/build-sandbox-helpers.mjs` for each architecture. Each is a separate program Mousse starts; none is linked into Mousse.

| Program | Version | Licence | Copyright | Source |
| --- | --- | --- | --- | --- |
| `bwrap/bwrap` (bubblewrap) | 0.13.1, unmodified | LGPL-2.0-or-later | Alexander Larsson and the bubblewrap contributors | https://github.com/containers/bubblewrap/releases/tag/v0.13.1 |
| `socat/socat` | 1.8.1.3, unmodified, built without OpenSSL or readline | GPL-2.0 | Gerhard Rieger and the socat contributors | http://www.dest-unreach.org/socat/ |
| libcap, linked into `bwrap` | 2.44 (Ubuntu 22.04's `libcap-dev`, the packaging computer's) | BSD-3-Clause or GPL-2.0; Mousse uses it under BSD-3-Clause | Andrew G. Morgan and the libcap contributors | https://git.kernel.org/pub/scm/libs/libcap/libcap.git |

The exact source archives `bwrap` and `socat` were built from ship beside them, in `resources/sandbox-helpers/sources/`, each with its full licence text (`COPYING`), with the script that built them (`build-sandbox-helpers.mjs`) and libcap's copyright and licence (`libcap-copyright`). `relay/mousse-sandbox-relay`, built from `native/sandbox-helpers`, is Mousse's own code in Rust and links only the Rust standard library (MIT or Apache-2.0, used under MIT; The Rust Project Developers).

## kokoro-js (read aloud's Kokoro text front end)

Adapted from `kokoro-js` 1.2.1 (Apache-2.0; hexgrad and Xenova), `dist/kokoro.js`:

- `src/main/readAloud/kokoroText.ts`: the text normalisation before phonemes, the tokenizer, and the choice of a voice's style by input length.

The full Apache License 2.0 text is in `node_modules/kokoro-js/LICENSE`.

## tinyasr (dictation's speech recognition)

Shipped unchanged from `tinyasr` (Apache-2.0; Dmytro Karaush), revision `c2e03f26442ab2e4b9e14c3919a85eede2f86d84` of https://github.com/dkaraush/tinyasr: `src/renderer/dictation/tinyasr/tinyasr.wasm`, built from `native/tinyasr-wasm` (Mousse's own wrapper, in Rust), which links the crate pinned in `native/tinyasr-wasm/Cargo.lock` and the Rust standard library (MIT or Apache-2.0, used under MIT; The Rust Project Developers).

The full Apache License 2.0 text is in `src/renderer/dictation/tinyasr/LICENSE`.

## Misaki (read aloud's English phonemes for Kokoro)

Adapted from `misaki` 0.9.4 (Apache-2.0; hexgrad), `misaki/en.py` and `misaki/espeak.py`:

- `src/main/readAloud/misakiEn.ts`: the gold lexicon's lookup, its rules for `-s`, `-ed` and `-ing`, stress and context, the splitting of words into parts, and the mapping from espeak-ng's phonemes to Misaki's.

Shipped unchanged from `misaki` 0.9.4: `misaki/data/us_gold.json` and `misaki/data/gb_gold.json`, as `resources/misaki/`, with the full Apache License 2.0 text in `resources/misaki/LICENSE`.

## ONNX Runtime and the ort crate (read aloud's voice engine)

The packages carry `resources/voice-engine/mousse-voice` (`mousse-voice.exe` on Windows), built from `native/voice-engine` (Mousse's own code, in Rust). It links ONNX Runtime 1.31 from the prebuilt libraries the `ort` crate downloads while building, the Rust standard library and these crates, unmodified and pinned in `native/voice-engine/Cargo.lock`. The crates offered under MIT or Apache-2.0 are used under MIT. On Windows, the Visual C++ runtime DLLs (`msvcp140.dll`, `msvcp140_1.dll`, `vcruntime140.dll`, `vcruntime140_1.dll`) from Visual Studio's redistributable folder sit beside the engine, under Microsoft's terms for redistributable code.

| Component | Licence | Copyright |
| --- | --- | --- |
| ONNX Runtime 1.31 | MIT | Microsoft Corporation |
| `ort` 2.0.0-rc.15 and `ort-sys` 2.0.0-rc.15 | MIT or Apache-2.0 | pyke.io |
| `smallvec` 1.16.5 | MIT or Apache-2.0 | The Servo Project Developers |
| Rust standard library (`std`, `core`, `alloc`) | MIT or Apache-2.0 | The Rust Project Developers |

```
MIT License

Copyright (c) Microsoft Corporation.
Copyright (c) pyke.io
Copyright (c) The Servo Project Developers
Copyright (c) The Rust Project Developers.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## sharp and libvips (pictures drawn smaller, and their colour)

The packages carry `sharp` 0.34.5 and its prebuilt parts for the platform they are built for, unmodified, under `resources/app.asar.unpacked/node_modules/` (`sharp`, `@img/sharp-<platform>`, `@img/sharp-libvips-<platform>` outside Windows, and `@img/colour`). Mousse calls them, from `src/mms/pictures/pictureCodec.ts`, to draw a picture of a bot's chat smaller for another device and to read its one colour. libvips and the libraries it is built with are separate shared libraries (`libvips-42.dll` and `libvips-cpp-*.dll` on Windows, `libvips-cpp.*` elsewhere), loaded at run time and kept apart from Mousse's own code, so they can be replaced by another build of the same version.

| Component | Licence | Copyright |
| --- | --- | --- |
| `sharp` 0.34.5 | Apache-2.0 | Lovell Fuller and others |
| `@img/sharp-<platform>` 0.34.5 | Apache-2.0 AND LGPL-3.0-or-later | Lovell Fuller and others |
| libvips 8.17.3 (in `@img/sharp-<platform>` on Windows, `@img/sharp-libvips-<platform>` elsewhere) | LGPL-3.0-or-later | John Cupitt and others |
| `@img/colour` 1.1.0 | MIT | Heather Arthur, Josh Junon and others (its `LICENSE.md`) |

The full Apache License 2.0 text is in `node_modules/sharp/LICENSE`. The libraries libvips is built with, and the licence each is used under, are listed in the `README.md` of `@img/sharp-<platform>` (Windows) or `@img/sharp-libvips-<platform>` (elsewhere), with the full texts in that package's `THIRD-PARTY-NOTICES.md` where it has one. The GNU Lesser General Public License 3.0 is at https://www.gnu.org/licenses/lgpl-3.0.html, and the source of libvips at https://github.com/libvips/libvips (version 8.17.3).

## Emojibase (emoji names)

Made from `emojibase-data` 18.0.0 (MIT) by `scripts/generate-emoji.mjs`:

- `src/renderer/assets/emoji.json`: the emoji, their GitHub shortcodes and English names, and the words people look for them by.

```
MIT License

Copyright (c) 2017-2019 Miles Johnson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
