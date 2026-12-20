# Where these spoken prompts come from

Written by `npm run exp:voice-lines -- --run` (`src/voiceLines.ts`, `src/core/voiceLines.ts`). Do not edit by hand.

**These voices are AI-generated. No person recorded them.**

- Service: OpenAI API, `POST https://api.openai.com/v1/audio/speech`
- Model: `gpt-4o-mini-tts`
- Voice: `onyx` (one of OpenAI's built-in voices; not a custom or cloned voice)
- Parameters: `response_format: mp3`; no instructions, speed or other options. The audio is stored exactly as received.
- Generated: 2026-12-17
- Texts: written for this project, in `lines.json`

## Terms relied on

Read on 2026-12-17. This is a record of what the pages said, not legal advice.

- [OpenAI Services Agreement](https://openai.com/policies/services-agreement/) (effective 2026-01-01), which covers the API. Section 4.1: the customer "owns all Output. OpenAI hereby assigns to Customer all OpenAI's right, title, and interest, if any, in and to Output."
- Nothing found there or in the [Service Terms](https://openai.com/policies/service-terms/) forbids redistributing API speech. The ban on distributing recordings in the Service Terms is about ChatGPT's voice conversations, not the API.
- [Text to speech guide](https://developers.openai.com/api/docs/guides/text-to-speech): "Our usage policies require you to provide a clear disclosure to end users that the TTS voice they are hearing is AI-generated and not a human voice." If you reuse these clips, say so too.
- The Services Agreement (section 3.3) and the [Usage Policies](https://openai.com/policies/usage-policies/) do not let OpenAI's customers use output, or supply it, to develop models that compete with OpenAI.

## Files

| File | Text | Seconds | kbps | SHA-256 |
| --- | --- | --- | --- | --- |
| `checkin-1.mp3` | 还在吗？不急，想好了接着说。 | 3.91 | 128 | `89107303b06d84923839ec2828db11f8e812fd323515a5f2e4555bf376ba9d3b` |
| `checkin-2.mp3` | 我在呢，慢慢想，不着急。 | 3.26 | 128 | `92d581cb5b25dcbea1d8481bfa77232f73b13daa6ec5e591c159b0b396da4ec0` |
| `checkin-3.mp3` | 还在想吗？不急，想好了再说。 | 3.91 | 128 | `71766352617f681527ea82d605479af00083652e36a0bd85a82107ee829fa2db` |
| `closeKept-1.mp3` | 我先不打扰了，刚才说的放在输入框里，回来按回车就能发出。 | 6.36 | 128 | `14dfce743c5d8ac4730b77d2a8673880f43b1502f250a9f8acdcd3a3bf77e153` |
| `closeKept-2.mp3` | 那我先停下了，你刚才的话我留在输入框里，回来按回车就行。 | 6.82 | 128 | `63ace7a100125e78b1d710fc3546d93129d9a2dd2296c2e69342652fddfc3267` |
| `closeEmpty-1.mp3` | 看你在忙，我先停下了，需要的时候点继续说叫我。 | 5.57 | 128 | `f6c47bd8da079d0440a0c3ea58b65bc65df3a8ddb9f71aca49e9419dbf825340` |
| `closeEmpty-2.mp3` | 好像没听到你说话，我先停一下，需要时点继续说叫我。 | 5.86 | 128 | `ea849af622dd2fa8c6aa158cecb1361ef478c297adca771c630ccc6353b79e59` |
