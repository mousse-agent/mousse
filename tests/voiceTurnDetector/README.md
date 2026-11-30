# Turn detector audio

`speech.s16le` is mono signed 16-bit little-endian PCM at 16 kHz. It says “Can you hear me?” and was synthesized using meSpeak 2.0.2 with the `en-us` voice at 188 words per minute, then linearly resampled from 22,050 Hz and trimmed of trailing silence. The generated clip is available under the repository's MIT license.

The test inserts exact pauses and creates keyboard-like noise with short bursts of seeded, decaying noise.
