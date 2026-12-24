# Third-party material

Gohan's own code is licensed under Apache-2.0. The material below comes from others and keeps its own licence.

It falls into two groups: files that are **in this repository**, and files that `npm install` downloads and your local server then gives to your browser.

## In this repository

### Fonts (`src/web/fonts/`)

| File | Font and version | Copyright | Licence |
| --- | --- | --- | --- |
| `Geist-var.woff2` | Geist 1.800, variable, weights 300–600 | 2024 The Geist Project Authors | SIL Open Font License 1.1, see `OFL-Geist.txt` |
| `GeistMono-var.woff2` | Geist Mono 1.701, variable, weights 400–500 | 2024 The Geist Project Authors | SIL Open Font License 1.1, see `OFL-GeistMono.txt` |
| `NotoSansSC-gb2312-var.woff2` | Noto Sans SC 2.004, variable, weights 300–500 | 2014–2021 Adobe | SIL Open Font License 1.1, see `OFL-NotoSansSC.txt` |

Versions and copyright lines were read from the font files. The download source and the command used to prepare the files were not recorded: the project's history and design notes were searched for them and they are not there (the files were added without that information). What is on record: before the fonts were bundled, the interface loaded the same three families from Google Fonts, which is a hint but not evidence of where these files came from; and `src/web/brand.css` says the Noto file holds the GB2312 hanzi plus CJK punctuation. Their weight ranges are limited, and the file name and character count (about 7,000) show that the Noto file is a subset, so treat the fonts as modified versions.

**Reserved font names.** The OFL does not allow a modified version to use a name the copyright holder has reserved.

- Noto Sans SC reserves the name "Source". The file is named "Noto Sans SC" and does not use "Source" as its font name.
- The Geist licence files name no reserved font name.

**When you redistribute them**, keep the three `OFL-*.txt` files with the fonts. The fonts may not be sold on their own, and they stay under the OFL.

### Spoken prompts (`src/web/voice-lines/`)

Seven short Chinese MP3 clips, played when you have been silent for a while. They are AI-generated speech.

They were generated with the OpenAI API, model `gpt-4o-mini-tts`, built-in voice `onyx`. `src/web/voice-lines/PROVENANCE.md` is the authority on where they come from. It is written by the script that makes the clips and lists the service, model, voice, date, the terms relied on and a SHA-256 for each file. `npm run exp:voice-lines` on its own only shows what would be made: it reads no key, sends nothing and changes no file. `npm run exp:voice-lines -- --run` is the paid call to OpenAI that makes them. It also needs `WP1C_BUDGET_LEDGER`, the absolute path of a spending ledger JSON file (`{ "groups": { "voice-lines-1": { "capUsd": 0.5, "usedUsd": 0 } } }`); there is no default, and without it the run stops before any key is read or anything is sent. If PROVENANCE.md is missing, or a clip's SHA-256 does not match it, the clip's source is unconfirmed.

**Licence: Apache-2.0**, like the rest of the repository (the clips and their texts in `lines.json`). The clips are AI-generated speech (OpenAI `gpt-4o-mini-tts`, voice `onyx`), not a human recording. If you reuse them, tell your listeners that the voice is AI-generated.

Gohan works without them. If a clip or `lines.json` is missing, nothing is spoken at that moment; the on-screen reminder and switching off the microphone still happen.

## Downloaded by `npm install` and served to your browser

These run in the page to detect speech. They are served from your own Mac, not from a CDN.

| Files | Package and version | Licence |
| --- | --- | --- |
| `ort.wasm.min.js`, `ort-wasm-simd-threaded.mjs`, `ort-wasm-simd-threaded.wasm` | `onnxruntime-web` 1.22.0 | MIT, Copyright (c) Microsoft Corporation |
| `bundle.min.js`, `vad.worklet.bundle.min.js` | `@ricky0123/vad-web` 0.0.30 | ISC, Copyright (c) 2022-present ricky0123 |
| `silero_vad_v5.onnx` | Silero VAD model, included in `@ricky0123/vad-web` | MIT, Copyright (c) 2020-present Silero Team |

The model file is byte-for-byte the same as the one in [Silero VAD v5.1.2](https://github.com/snakers4/silero-vad/tree/v5.1.2).

The npm packages `onnxruntime-web` and `@ricky0123/vad-web` do not contain their full licence texts. They are here:

- ONNX Runtime: [LICENSE](https://github.com/microsoft/onnxruntime/blob/v1.22.0/LICENSE) and [ThirdPartyNotices.txt](https://github.com/microsoft/onnxruntime/blob/v1.22.0/ThirdPartyNotices.txt), which covers code compiled into the WASM file
- vad-web: [LICENSE](https://github.com/ricky0123/vad/blob/@ricky0123/vad-web/v0.0.30/LICENSE) (at the `@ricky0123/vad-web/v0.0.30` tag)
- Silero VAD: [LICENSE](https://github.com/snakers4/silero-vad/blob/v5.1.2/LICENSE)

## Other npm packages

These run in the local server and are not sent to the browser.

| Package | Version | Licence |
| --- | --- | --- |
| `@anthropic-ai/sdk` | 0.102.0 | MIT |
| `@mozilla/readability` | 0.6.0 | Apache-2.0 |
| `linkedom` | 0.18.12 | ISC |
| `zod` | 4.4.3 | MIT |

Their own dependencies are listed with versions and licences in `package-lock.json`. Those are under MIT, ISC, BSD, Apache-2.0 or the Unlicense.

## Is a NOTICE file needed?

Not for this repository as it is today. It contains no third-party Apache-2.0 code whose NOTICE would have to be passed on. The fonts carry their own licence files, and the npm packages are downloaded by each user.

This changes if someone distributes Gohan **together with** `node_modules`, for example as a packaged app. That package must include the licence texts above, the ONNX Runtime third-party notices, and the licences of all included packages.
