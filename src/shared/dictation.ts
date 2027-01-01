import type { LocalModelFile, LocalModelManifest, LocalModelStatus } from './localModels'
import { TINYASR_PACKS, TINYASR_REVISION, type TinyAsrPack } from './tinyasrPacks'

/**
 * Dictation: the composer's microphone button records speech and types the transcript into the
 * message box. The speech-to-text model is either one from a configured provider (transcribed by
 * the daemon with that provider's credential) or a local model downloaded from Hugging Face and
 * run in the renderer.
 */

/** The model the user picked for dictation. Stored per profile in the renderer. */
export type DictationSelection =
  | { source: 'provider'; providerId: string; modelId: string; label: string }
  | { source: 'local'; modelId: LocalSttModelId; label: string }

// ---------------------------------------------------------------------------------------------
// Local models
// ---------------------------------------------------------------------------------------------

export type LocalSttModelId =
  | 'moonshine-tiny'
  | 'moonshine-base'
  | 'whisper-base'
  | 'parakeet-tdt-110m'
  | 'parakeet-tdt-0.6b-v3'
  | 'parakeet-unified-en-0.6b'
  | 'parakeet-tdt-0.6b-v2'
  | 'whisper-small'
  | 'cohere-transcribe-2-nano'
  | `tinyasr-${string}`

interface LocalSttModelBase extends LocalModelManifest {
  id: LocalSttModelId
  /** Sample rate of the mono PCM the model expects. */
  sampleRate: number
  /** Longest audio the model transcribes in one pass; longer recordings are split. */
  maxSegmentSeconds: number
}

interface TransformersSttModelBase extends LocalSttModelBase {
  /** transformers.js dtype per ONNX component; selects the files in `files`. */
  dtype: Readonly<Record<string, 'q8'>>
}

/** A Moonshine model run through transformers.js's speech recognition pipeline. */
export interface MoonshineSttModel extends TransformersSttModelBase {
  runtime: 'moonshine'
}

/**
 * A Whisper model run through transformers.js. The pipeline always assumes English for a
 * multilingual model, so `whisperWorker.ts` detects the spoken language itself.
 */
export interface WhisperSttModel extends TransformersSttModelBase {
  runtime: 'whisper'
}

export type TransformersSttModel = MoonshineSttModel | WhisperSttModel

/**
 * A NeMo transducer exported by sherpa-onnx, decoded with TDT greedy search. A plain RNN-T joiner
 * scores no durations, which the same search reads as standard RNN-T greedy decoding.
 */
export interface NemoTransducerSttModel extends LocalSttModelBase {
  runtime: 'nemo-transducer'
  /** Mel bins the encoder takes. */
  featureSize: number
  encoder: string
  decoder: string
  joiner: string
  /** Width of the prediction network's LSTM state. */
  predictorSize: number
  /** Stacked LSTM layers in the prediction network. */
  predictorLayers: number
  /** `<piece> <id>` per line; the last id is the blank token. */
  tokens: string
}

/**
 * A Cohere Transcribe model exported as three ONNX graphs, each with its weights beside it in
 * `<graph>.data`: the Conformer encoder, a graph that turns the encoder output into the decoder's
 * cross-attention cache, and one decoder step with its self-attention cache. `cohereRecognizer.ts`
 * computes the log-mel features from `frontend`, feeds `prompt` one token at a time and decodes
 * greedily until `eosTokenId`.
 */
export interface CohereAsrSttModel extends LocalSttModelBase {
  runtime: 'cohere-asr'
  /** Mel bins the encoder takes. */
  featureSize: number
  encoder: string
  cacheInit: string
  decoder: string
  /** float32: a 400-sample Hann window, then the mel filters (`featureSize` rows of 257 FFT bins). */
  frontend: string
  /** Hugging Face `tokenizer.json`; ids are decoded with its vocabulary and byte fallback. */
  tokenizer: string
  /** Decoder prompt: the start, language and transcript-mode tokens. */
  prompt: readonly number[]
  eosTokenId: number
  /** Most prompt and generated tokens in one segment. */
  maxTokens: number
  /** Shape of each decoder layer's self-attention cache. */
  decoderHeads: number
  headSize: number
}

/**
 * One language of a TinyASR (Telegram) pack, run by the TinyASR library compiled to WebAssembly
 * (`tinyasrRecognizer.ts`). The library needs the pack and the Silero voice-activity model from the
 * same repository, both stored unpacked from their `.gz` copies.
 */
export interface TinyAsrSttModel extends LocalSttModelBase {
  runtime: 'tinyasr'
  /** The int4 recognizer pack (`.tzf`). */
  recognizer: string
  /** Silero VAD (`.onnx`) the library detects pauses with. */
  voiceActivity: string
  /** The language it recognizes, by the code the pack names. */
  language: string
}

export type LocalSttModel = TransformersSttModel | NemoTransducerSttModel | CohereAsrSttModel | TinyAsrSttModel

/**
 * `compare.englishWer` is the average word error rate of the original model on the Hugging Face
 * Open ASR Leaderboard's English short-form sets (AMI, Earnings-22, GigaSpeech, LibriSpeech clean
 * and other, SPGISpeech, TED-LIUM, VoxPopuli), from
 * https://github.com/huggingface/open_asr_leaderboard/blob/16743c6dabc69abcb8fd5bf529a95e3c6c16ac3c/scripts/data/en_shortform.csv
 * Mousse runs quantized copies, which may differ slightly. A model missing from that file takes
 * the figure its model card reports for the same eight sets, as noted on the model.
 */
const ENGLISH = { count: 1, name: 'English' }

/**
 * Moonshine Tiny (Useful Sensors) as converted for transformers.js in
 * `onnx-community/moonshine-tiny-ONNX`. English only and the smallest model offered; same files and
 * runtime as Moonshine Base.
 */
export const MOONSHINE_TINY: MoonshineSttModel = {
  id: 'moonshine-tiny',
  label: 'Moonshine Tiny',
  description: 'English, fastest',
  compare: { languages: ENGLISH, englishWer: 12.65 },
  parameters: '27M',
  license: 'MIT',
  homepage: 'https://huggingface.co/moonshine-ai/moonshine-tiny',
  repo: 'onnx-community/moonshine-tiny-ONNX',
  revision: 'a6da1241cd305dcd64eab1edbd615f2bb9aabb95',
  runtime: 'moonshine',
  dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
  sampleRate: 16000,
  maxSegmentSeconds: 30,
  files: [
    { path: 'config.json', size: 921, sha256: '558e1e02069137c796ace1e50c48d8fe451f04a295929138e6bea885517f0edb' },
    { path: 'generation_config.json', size: 147, sha256: 'f9b3f711b57be7def2e50a8942f64f36ee0a55fad5b84ff93a687b6c5bcc1d44' },
    { path: 'preprocessor_config.json', size: 128, sha256: 'fa43a7017ef85cd1d0fba0d9aae77c8adb16990ae6f11115631f41ec5d8aa679' },
    { path: 'tokenizer.json', size: 3761754, sha256: '7b913404bdd039af4756783218af4440bc07fb7d6d8258d677e34f95b3ec416f' },
    { path: 'tokenizer_config.json', size: 135735, sha256: 'edaee394565d428ea98a663ae7209cdcfeefc5585c42d7a570ff7c986df2cd15' },
    { path: 'onnx/encoder_model_quantized.onnx', size: 7937661, sha256: 'c6fc4b7bc5af75c0591fd157a1f3829b533d18e9769a888fd95a62e470dd4f4a' },
    { path: 'onnx/decoder_model_merged_quantized.onnx', size: 20243286, sha256: 'eed87831c3a6103534aae7d47a5d485025c659a1323901513961c39fe8a1a367' }
  ]
}

/**
 * Moonshine Base (Useful Sensors) as converted for transformers.js in
 * `onnx-community/moonshine-base-ONNX`. English only; the q8 encoder and merged decoder run on CPU
 * through WebAssembly.
 */
export const MOONSHINE_BASE: MoonshineSttModel = {
  id: 'moonshine-base',
  label: 'Moonshine Base',
  description: 'English',
  compare: { languages: ENGLISH, englishWer: 9.99 },
  parameters: '61M',
  license: 'MIT',
  homepage: 'https://huggingface.co/UsefulSensors/moonshine-base',
  repo: 'onnx-community/moonshine-base-ONNX',
  revision: 'b1e9b6aae3c3c7298f10c3798393fdf38e8fbbad',
  runtime: 'moonshine',
  dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
  sampleRate: 16000,
  maxSegmentSeconds: 30,
  files: [
    { path: 'config.json', size: 922, sha256: 'fab7241d1e9fc6c2370c4c6dfb5da79bb54d67ed9ab6b507ac51d29d2abe01d1' },
    { path: 'generation_config.json', size: 147, sha256: 'f9b3f711b57be7def2e50a8942f64f36ee0a55fad5b84ff93a687b6c5bcc1d44' },
    { path: 'preprocessor_config.json', size: 128, sha256: 'fa43a7017ef85cd1d0fba0d9aae77c8adb16990ae6f11115631f41ec5d8aa679' },
    { path: 'tokenizer.json', size: 3761754, sha256: '7b913404bdd039af4756783218af4440bc07fb7d6d8258d677e34f95b3ec416f' },
    { path: 'tokenizer_config.json', size: 135735, sha256: 'edaee394565d428ea98a663ae7209cdcfeefc5585c42d7a570ff7c986df2cd15' },
    { path: 'onnx/encoder_model_quantized.onnx', size: 20513063, sha256: '1dd9ab0a7f987113d30affcba5a068d11c8f90fa0223caa3e491ade431ad9751' },
    { path: 'onnx/decoder_model_merged_quantized.onnx', size: 42498870, sha256: 'cc9f3cd6698a369c6008b41aa60aa3fb3322e7f03c9bdf19d8e6b7200afca4f3' }
  ]
}

/**
 * NVIDIA Parakeet TDT-CTC 110M (transducer branch) in sherpa-onnx's int8 export,
 * `sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8` from the k2-fsa/sherpa-onnx
 * releases. Hugging Face has no official copy of the int8 files, so they come from a mirror whose
 * bytes match that release exactly (the hashes below are the release's). English with punctuation
 * and capitals; runs on CPU through WebAssembly.
 */
export const PARAKEET_TDT_110M: NemoTransducerSttModel = {
  id: 'parakeet-tdt-110m',
  label: 'Parakeet TDT 110M',
  description: 'English with punctuation',
  compare: { languages: ENGLISH, englishWer: 7.49 },
  parameters: '110M',
  license: 'CC-BY-4.0',
  homepage: 'https://huggingface.co/nvidia/parakeet-tdt_ctc-110m',
  repo: 'punitd/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8',
  revision: '66a4fa70643dc7ce25c9b38b2f87e1b35ddad33d',
  runtime: 'nemo-transducer',
  sampleRate: 16000,
  maxSegmentSeconds: 30,
  featureSize: 80,
  encoder: 'encoder.int8.onnx',
  decoder: 'decoder.int8.onnx',
  joiner: 'joiner.int8.onnx',
  predictorSize: 640,
  predictorLayers: 1,
  tokens: 'tokens.txt',
  files: [
    { path: 'tokens.txt', size: 9953, sha256: '450e56bd2f036fe5b6aa821865838cc5aa9d8b0106134ce9a9ba0664abe6cd10' },
    { path: 'decoder.int8.onnx', size: 3955863, sha256: 'f7c331c5504c2e593c76ed22b728e3f554af6c4a383dde862e719ced08b1da19' },
    { path: 'joiner.int8.onnx', size: 1411403, sha256: 'bf7dff69e9f2cdbe9943d70da358f38b361c115ba0105bae7e908e0d6ec782f6' },
    { path: 'encoder.int8.onnx', size: 131113202, sha256: '0f35509ddeb9b39002fb077d979a9fe74f06eb0bc4dd5c34f512f82e5111d657' }
  ]
}
/**
 * OpenAI Whisper Base as converted for transformers.js in `onnx-community/whisper-base`.
 * Multilingual: the spoken language is detected for each recording. The q8 encoder and merged
 * decoder run on CPU through WebAssembly.
 */
export const WHISPER_BASE: WhisperSttModel = {
  id: 'whisper-base',
  label: 'Whisper Base',
  description: '99 languages',
  // The leaderboard lists only the English-only whisper-base.en, not this multilingual model.
  compare: { languages: { count: 99 } },
  parameters: '74M',
  license: 'Apache-2.0',
  homepage: 'https://huggingface.co/openai/whisper-base',
  repo: 'onnx-community/whisper-base',
  revision: '1846881b6b3a3024392c1eea3ad983695bc23925',
  runtime: 'whisper',
  dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
  sampleRate: 16000,
  maxSegmentSeconds: 30,
  files: [
    { path: 'config.json', size: 2243, sha256: 'f4d0608f7d918166da7edb3e188de5ef1bfe70d9802e785d271fd88111e9cf4b' },
    { path: 'generation_config.json', size: 3832, sha256: '61070cf8de25b1e9256e8e102ded49d8d24a8369ed36ef84fdf21549e68125a0' },
    { path: 'preprocessor_config.json', size: 339, sha256: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d' },
    { path: 'tokenizer.json', size: 2480466, sha256: '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566' },
    { path: 'tokenizer_config.json', size: 282682, sha256: '2e036e4dbacfdeb7242c7d4ec4149f4a16e86026048f94d1637e3a8ee9c6a573' },
    { path: 'onnx/encoder_model_quantized.onnx', size: 23201314, sha256: '5862993336bf33acd23736071aae2b32261d3b1b2f37780194460d4ef974dd46' },
    { path: 'onnx/decoder_model_merged_quantized.onnx', size: 53693315, sha256: 'fa3ef9902734ce5ae6f9ef2bdb2ba9a6c4b5785b09f4f420ce036573dc9d090b' }
  ]
}

/**
 * NVIDIA Parakeet TDT 0.6B v3 in sherpa-onnx's int8 export, published by the sherpa-onnx
 * maintainer as `csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`. Transcribes 25 European
 * languages with punctuation and capitals. Unlike the 110M model it takes 128 mel bins, its
 * prediction network has two LSTM layers, and its vocabulary has 8192 pieces. The 650 MB encoder
 * runs on CPU through WebAssembly.
 */
export const PARAKEET_TDT_06B_V3: NemoTransducerSttModel = {
  id: 'parakeet-tdt-0.6b-v3',
  label: 'Parakeet TDT 0.6B v3',
  description: '25 European languages',
  compare: { languages: { count: 25 }, englishWer: 6.32 },
  parameters: '600M',
  license: 'CC-BY-4.0',
  homepage: 'https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3',
  repo: 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
  revision: '2bda32ec70b097a55adaa07d9a7173915b43cc78',
  runtime: 'nemo-transducer',
  sampleRate: 16000,
  maxSegmentSeconds: 30,
  featureSize: 128,
  encoder: 'encoder.int8.onnx',
  decoder: 'decoder.int8.onnx',
  joiner: 'joiner.int8.onnx',
  predictorSize: 640,
  predictorLayers: 2,
  tokens: 'tokens.txt',
  files: [
    { path: 'tokens.txt', size: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
    { path: 'decoder.int8.onnx', size: 11845275, sha256: '179e50c43d1a9de79c8a24149a2f9bac6eb5981823f2a2ed88d655b24248db4e' },
    { path: 'joiner.int8.onnx', size: 6355277, sha256: '3164c13fc2821009440d20fcb5fdc78bff28b4db2f8d0f0b329101719c0948b3' },
    { path: 'encoder.int8.onnx', size: 652184281, sha256: 'acfc2b4456377e15d04f0243af540b7fe7c992f8d898d751cf134c3a55fd2247' }
  ]
}

/**
 * NVIDIA Parakeet Unified English 0.6B (FastConformer RNN-T, trained for both streaming and offline
 * use) in sherpa-onnx's int8 offline export, published by the sherpa-onnx maintainer. Mousse runs it
 * offline on each piece of live dictation. English with punctuation and capitals.
 */
export const PARAKEET_UNIFIED_EN: NemoTransducerSttModel = {
  id: 'parakeet-unified-en-0.6b',
  label: 'Parakeet Unified English',
  description: 'English, fewest wrong words',
  // Not on the leaderboard: mean of the model card's offline WERs on the leaderboard's eight English
  // sets (AMI 10.14, Earnings-22 11.16, GigaSpeech 10.05, LibriSpeech 1.63 and 3.11, SPGISpeech
  // 2.04, TED-LIUM 3.39, VoxPopuli 5.77),
  // https://huggingface.co/nvidia/parakeet-unified-en-0.6b/blob/fe53cd885760c96b6a5f51a0bfd362cb4584a98b/README.md
  compare: { languages: ENGLISH, englishWer: 5.91 },
  parameters: '600M',
  license: 'NVIDIA Open Model License',
  homepage: 'https://huggingface.co/nvidia/parakeet-unified-en-0.6b',
  repo: 'csukuangfj2/sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming',
  revision: '8c3a10fb13408c7a7054f6898958bf1c64a8d6c7',
  runtime: 'nemo-transducer',
  sampleRate: 16000,
  maxSegmentSeconds: 30,
  featureSize: 128,
  encoder: 'encoder.int8.onnx',
  decoder: 'decoder.int8.onnx',
  joiner: 'joiner.int8.onnx',
  predictorSize: 640,
  predictorLayers: 2,
  tokens: 'tokens.txt',
  files: [
    { path: 'tokens.txt', size: 8952, sha256: 'dc0b4584ab2e4ddbf888425c076c61b736e7356a015250db7d307e6f1a8188ff' },
    { path: 'decoder.int8.onnx', size: 7257753, sha256: 'a5e223392c90e75f8144cdb5eb95af7625db389e39edef2bd1a9c872b3298fe6' },
    { path: 'joiner.int8.onnx', size: 1735860, sha256: '869f43f7d24595c55581ad3bf249a935fb8a71389fbdaa7504b9f46f93140f8a' },
    { path: 'encoder.int8.onnx', size: 654040552, sha256: '6716910b7a0833997fec7a410494c995d70124001a0e9b66d6370d6aced577e0' }
  ]
}

/**
 * NVIDIA Parakeet TDT 0.6B v2 in sherpa-onnx's int8 export, published by the sherpa-onnx maintainer.
 * English with punctuation and capitals; the same shape as v3 with a 1024-piece vocabulary.
 */
export const PARAKEET_TDT_06B_V2: NemoTransducerSttModel = {
  id: 'parakeet-tdt-0.6b-v2',
  label: 'Parakeet TDT 0.6B v2',
  description: 'English with punctuation',
  // Wait: one run on an 8 s clip took 12 ms; estimated as v3's 216 ms, the same size of encoder.
  compare: { languages: ENGLISH, englishWer: 6.05 },
  parameters: '600M',
  license: 'CC-BY-4.0',
  homepage: 'https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2',
  repo: 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8',
  revision: '1ab9323565ddb038682214b292f588070a538ce2',
  runtime: 'nemo-transducer',
  sampleRate: 16000,
  maxSegmentSeconds: 30,
  featureSize: 128,
  encoder: 'encoder.int8.onnx',
  decoder: 'decoder.int8.onnx',
  joiner: 'joiner.int8.onnx',
  predictorSize: 640,
  predictorLayers: 2,
  tokens: 'tokens.txt',
  files: [
    { path: 'tokens.txt', size: 9384, sha256: 'ec182b70dd42113aff6c5372c75cac58c952443eb22322f57bbd7f53977d497d' },
    { path: 'decoder.int8.onnx', size: 7257753, sha256: 'b6bb64963457237b900e496ee9994b59294526439fbcc1fecf705b31a15c6b4e' },
    { path: 'joiner.int8.onnx', size: 1739080, sha256: '7946164367946e7f9f29a122407c3252b680dbae9a51343eb2488d057c3c43d2' },
    { path: 'encoder.int8.onnx', size: 652184296, sha256: 'a32b12d17bbbc309d0686fbbcc2987b5e9b8333a7da83fa6b089f0a2acd651ab' }
  ]
}


/** OpenAI Whisper Small as converted for transformers.js; multilingual like Whisper Base. */
export const WHISPER_SMALL: WhisperSttModel = {
  id: 'whisper-small',
  label: 'Whisper Small',
  description: '99 languages',
  // The leaderboard lists only the English-only whisper-small.en. Wait: one run on an 8 s clip took
  // 3.5 s; estimated at 5 s, as Whisper Base waited longer on the longer clip.
  compare: { languages: { count: 99 } },
  parameters: '242M',
  license: 'Apache-2.0',
  homepage: 'https://huggingface.co/openai/whisper-small',
  repo: 'onnx-community/whisper-small',
  revision: '36050c46d777d46dc4b5f43f6d90574fc38f8732',
  runtime: 'whisper',
  dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
  sampleRate: 16000,
  maxSegmentSeconds: 30,
  files: [
    { path: 'config.json', size: 2227, sha256: '457854d452f17661e197d74aee12b8e74fb75ba30ebfaa7426d0d61ea1e08a18' },
    { path: 'generation_config.json', size: 3893, sha256: 'f538b28220c6a6d6f1af1458d4141cacb4ef4963df3de98a19490440c412ddf0' },
    { path: 'preprocessor_config.json', size: 339, sha256: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d' },
    { path: 'tokenizer.json', size: 2480466, sha256: '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566' },
    { path: 'tokenizer_config.json', size: 282683, sha256: '2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce' },
    { path: 'onnx/encoder_model_quantized.onnx', size: 92326160, sha256: 'a43a83f3c5361cd591cfa7c36f14b43cf7cb22f47a415cc14a8d557be800fa92' },
    { path: 'onnx/decoder_model_merged_quantized.onnx', size: 156750845, sha256: 'ec07c3cbb64172c39791e26ee870a65ac22b458c36722bfe2776b3dbf741e0c9' }
  ]
}

/**
 * Cohere Transcribe 2 Nano (Cohere Labs), from an ONNX export of the official checkpoint
 * (`CohereLabs/cohere-transcribe-2.0-nano` at 1ea4724e) whose matrix weights are 4-bit. No official
 * ONNX copy exists yet. The export stores each `.data` file packed; the download restores it and
 * checks the restored bytes against the export's manifest. Its transcripts of the checkpoint's own
 * test clips match the reference ones in its `tests/samples.json`.
 * 14 languages (European, Chinese, Japanese, Korean, Vietnamese and Arabic) with punctuation.
 * Dictation detects the language and asks for a clean transcript, without fillers and repetitions.
 */
export const COHERE_TRANSCRIBE_2_NANO: CohereAsrSttModel = {
  id: 'cohere-transcribe-2-nano',
  label: 'Cohere Transcribe 2 Nano',
  description: '14 languages',
  // Cohere reports English WER only on the leaderboard's newer sets (5.22 on its seven public sets),
  // not on the eight sets the other figures use, so none is shown. Wait: three runs of a 26 s clip
  // (FLEURS, from the checkpoint's tests) took 556, 641 and 105 ms; a 104 s recording took 616 ms.
  compare: { languages: { count: 14 } },
  parameters: '450M',
  license: 'Apache-2.0',
  homepage: 'https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano',
  repo: 'whisperian/cohere-transcribe-2.0-nano-onnx',
  revision: 'd3beeb71aba1920e59e2e3b83ecae8a5501c42bf',
  runtime: 'cohere-asr',
  sampleRate: 16000,
  maxSegmentSeconds: 30,
  featureSize: 128,
  encoder: 'encoder/model.onnx',
  cacheInit: 'cache_init/model.onnx',
  decoder: 'decoder/model.onnx',
  frontend: 'frontend.f32',
  tokenizer: 'tokenizer.json',
  // The default prompt: the decoder start token, <|startofcontext|><|startoftranscript|><|pnc|>,
  // <|clean|> and <|unklang|> (detect the language), from the export's manifest
  // (`prompts.auto.clean`). `coherePromptTokens` swaps the style and language tokens.
  prompt: [13764, 7, 4, 5, 222, 21],
  eosTokenId: 3,
  maxTokens: 512,
  decoderHeads: 4,
  headSize: 128,
  files: [
    { path: 'tokenizer.json', size: 1816684, sha256: 'e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5' },
    { path: 'frontend.f32', size: 133184, sha256: '9146ac7cbdcc9daa9d28e4ef7ee9959b44a6990a30e8af2698ead4ab49176f9f' },
    { path: 'cache_init/model.onnx', size: 13286, sha256: '32736cb129c7929aa5b2e37ae864981eff86832c7e66c1f39ed1c873d48e0f15' },
    {
      path: 'cache_init/model.onnx.data',
      size: 5734400,
      sha256: 'd9b3bc0ec71c2166733d0c6bf0bd11cdbf305ea2d50c0f1c997e2ae6b8d1a438',
      packed: { path: 'cache_init/model.onnx.data.bsgz', size: 4731178, sha256: '1f554d5d404e74458abd575f8db3d5deca5cca6c411dd25942c397d9500ff3a8', encoding: 'byte-shuffle-gzip' }
    },
    { path: 'decoder/model.onnx', size: 81613, sha256: '217598cecc5bd27cfea934d73c6985d8e603d95500629db2e4116bbcd30f8ca4' },
    {
      path: 'decoder/model.onnx.data',
      size: 103862272,
      sha256: 'd920308c540eda9bbd5b704ceb0abfc4bc89c8621c86903418baf24c3a786369',
      packed: { path: 'decoder/model.onnx.data.bsgz', size: 54005793, sha256: 'adee318d37e2aed546786edc48dbf2de42e0cbcb4de53a40af1629cc3d703a9b', encoding: 'byte-shuffle-gzip' }
    },
    { path: 'encoder/model.onnx', size: 525638, sha256: '843be8dcae072d316b6f6bbe3fe2f11ecf5c61db4d467d23479d3a155478d364' },
    {
      path: 'encoder/model.onnx.data',
      size: 369399808,
      sha256: '8447360f0ff3d0996b83f4864ff0e4a01649c5e06225a7fa4a8b222d72f22870',
      packed: { path: 'encoder/model.onnx.data.bsgz', size: 223459963, sha256: '0116380d777d37eb485b025a3e1d73b1fed01cc0fa5278c3b5ee344c958f8ac9', encoding: 'byte-shuffle-gzip' }
    }
  ]
}

/** Detects pauses for every TinyASR pack. */
const SILERO_VAD: LocalModelFile = {
  path: 'models/silero_vad.onnx',
  size: 2204103,
  sha256: 'f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31',
  packed: { path: 'models/silero_vad.onnx.gz', size: 1936861, sha256: '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13', encoding: 'gzip' }
}

/**
 * TinyASR, the official int4 packs from Telegram's `TelegramMessenger/TinyASR`: one model per language, as the
 * library recognizes exactly one per pass and never detects it. Languages of one pack share its file, which
 * `LocalModelManager` downloads and stores once. Punctuation and capitals.
 */
const tinyAsrModels = (pack: TinyAsrPack): TinyAsrSttModel[] =>
  Object.entries(pack.languages).map(([code, language]) => {
    const recognizer = `models/${pack.name}.tzf`
    return {
      id: `tinyasr-${code.toLowerCase().replace('_', '-').replace('å', 'a')}`,
      label: `TinyASR ${language}`,
      description: `${language} with punctuation`,
      // The model card gives FLEURS and Common Voice figures, not the leaderboard sets, so none is shown.
      compare: { languages: { count: 1, name: language } },
      pack: { of: 'tinyasr', name: 'TinyASR', code, language },
      parameters: `${pack.parameters}M`,
      license: 'Apache-2.0',
      homepage: 'https://huggingface.co/TelegramMessenger/TinyASR',
      repo: 'TelegramMessenger/TinyASR',
      revision: TINYASR_REVISION,
      runtime: 'tinyasr',
      sampleRate: 16000,
      maxSegmentSeconds: 30,
      recognizer,
      voiceActivity: SILERO_VAD.path,
      language: code,
      files: [SILERO_VAD, { path: recognizer, size: pack.size, sha256: pack.sha256, packed: { path: `${recognizer}.gz`, size: pack.packedSize, sha256: pack.packedSha256, encoding: 'gzip' } }]
    }
  })

export const TINYASR_MODELS: readonly TinyAsrSttModel[] = TINYASR_PACKS.flatMap(tinyAsrModels)

/** `verbatim` keeps fillers and repetitions; `clean` drops them. */
export type CoherePromptStyle = 'verbatim' | 'clean'

/**
 * The 14 languages Cohere Transcribe 2 Nano supports, with each one's language token. The ids, and
 * the base, style and auto-language tokens below, are read from the vocabulary of the checkpoint's
 * GGUF conversion (`cohere-transcribe-2.0-nano-Q8_0.gguf`), the same ids as its `tokenizer.json`.
 */
export const COHERE_LANGUAGES: ReadonlyArray<{ code: string; label: string; tokenId: number }> = [
  { code: 'ar', label: 'Arabic', tokenId: 28 },
  { code: 'zh', label: 'Chinese', tokenId: 50 },
  { code: 'nl', label: 'Dutch', tokenId: 60 },
  { code: 'en', label: 'English', tokenId: 62 },
  { code: 'fr', label: 'French', tokenId: 69 },
  { code: 'de', label: 'German', tokenId: 76 },
  { code: 'el', label: 'Greek', tokenId: 77 },
  { code: 'it', label: 'Italian', tokenId: 97 },
  { code: 'ja', label: 'Japanese', tokenId: 98 },
  { code: 'ko', label: 'Korean', tokenId: 110 },
  { code: 'pl', label: 'Polish', tokenId: 148 },
  { code: 'pt', label: 'Portuguese', tokenId: 149 },
  { code: 'es', label: 'Spanish', tokenId: 169 },
  { code: 'vi', label: 'Vietnamese', tokenId: 194 }
]

/** Decoder start `▁`, `<|startofcontext|>`, `<|startoftranscript|>`, `<|pnc|>`. */
const COHERE_PROMPT_BASE = [13764, 7, 4, 5] as const
const COHERE_STYLE_TOKENS: Record<CoherePromptStyle, number> = { verbatim: 221, clean: 222 }
/** `<|unklang|>`: the model detects the language. */
const COHERE_AUTO_LANGUAGE_TOKEN = 21

/**
 * The decoder prompt for a language and style: the base tokens, the style token, then the language
 * token. A missing or unsupported language (`'auto'` included) lets the model detect it; a regional
 * code such as `pt-BR` uses its base language. Options left out keep what `model.prompt` asks for.
 * A model whose prompt does not have the Nano layout is returned unchanged.
 */
export function coherePromptTokens(
  model: Pick<CohereAsrSttModel, 'prompt'>,
  options: { language?: string | null; style?: CoherePromptStyle } = {}
): readonly number[] {
  const { prompt } = model
  const styles = Object.values(COHERE_STYLE_TOKENS)
  const fitsLayout =
    prompt.length === COHERE_PROMPT_BASE.length + 2 && COHERE_PROMPT_BASE.every((token, index) => prompt[index] === token) && styles.includes(prompt[4])
  if (!fitsLayout) return prompt
  const style = options.style ? COHERE_STYLE_TOKENS[options.style] : prompt[4]
  let language = prompt[5]
  if (options.language !== undefined) {
    const code = options.language?.trim().toLowerCase().split(/[-_]/)[0]
    language = COHERE_LANGUAGES.find((entry) => entry.code === code)?.tokenId ?? COHERE_AUTO_LANGUAGE_TOKEN
  }
  return [...COHERE_PROMPT_BASE, style, language]
}

/** Listed in this order in the model picker. */
export const LOCAL_STT_MODELS: readonly LocalSttModel[] = [
  MOONSHINE_TINY,
  MOONSHINE_BASE,
  WHISPER_BASE,
  PARAKEET_TDT_110M,
  PARAKEET_TDT_06B_V3,
  PARAKEET_UNIFIED_EN,
  PARAKEET_TDT_06B_V2,
  WHISPER_SMALL,
  COHERE_TRANSCRIBE_2_NANO,
  ...TINYASR_MODELS
]

/** Suggested first in the model dialog: the fewest wrong words in English, with punctuation. */
export const RECOMMENDED_STT_MODEL_ID: LocalSttModelId = 'parakeet-unified-en-0.6b'

export function findLocalSttModel(modelId: string): LocalSttModel | undefined {
  return LOCAL_STT_MODELS.find((model) => model.id === modelId)
}

export type LocalSttModelStatus = LocalModelStatus<LocalSttModelId>

// ---------------------------------------------------------------------------------------------
// Provider models
// ---------------------------------------------------------------------------------------------

/**
 * Most sound a provider request may carry; the app sends pieces of at most 0.9 MB. It travels to the daemon
 * base64-encoded in one protocol frame (4 MiB).
 */
export const PROVIDER_STT_MAX_BYTES = 2_200_000

export interface ProviderTranscriptionRequest {
  providerId: string
  modelId: string
  audio: Uint8Array
  /** What kind of sound file it is, e.g. `audio/wav`. */
  mimeType: string
}

export interface ProviderTranscriptionResult {
  text: string
}
