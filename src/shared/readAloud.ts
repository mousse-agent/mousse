import { localModelBytes, localModelFileUrl, type LocalModelFile, type LocalModelManifest, type LocalModelState, type LocalModelStatus } from './localModels'
import type { LlmProviderOption } from './settings'

/**
 * Read aloud: speaks a chat message with a text-to-speech model. The model is either a TTS model
 * from a configured provider (synthesized by the daemon with that provider's credential) or a local
 * model downloaded from Hugging Face and run in the renderer.
 */

/** The model the user picked for read aloud. Stored per profile in the renderer. */
export type ReadAloudSelection =
  | { source: 'provider'; providerId: string; modelId: string; label: string }
  | { source: 'local'; modelId: LocalTtsModelId; label: string }

// ---------------------------------------------------------------------------------------------
// Local models
// ---------------------------------------------------------------------------------------------

export type PocketTtsLanguage = 'en' | 'fr' | 'de' | 'es' | 'it' | 'pt' | 'nl'

export type PocketTtsModelId = `pocket-tts-${PocketTtsLanguage}`

export type LocalTtsModelId =
  | 'kokoro-82m'
  | 'kitten-tts-mini'
  | 'kitten-tts-micro'
  | 'kitten-tts-nano'
  | 'supertonic-3'
  | 'phonon-31m-en'
  | PocketTtsModelId

export type LocalTtsModelFile = LocalModelFile

/** A voice of a local model. `id` is the model's own voice name, e.g. `af_heart`. */
export interface LocalTtsVoice {
  id: string
  label: string
}

interface LocalTtsModelBase extends LocalModelManifest {
  id: LocalTtsModelId
  defaultVoice: string
  /** Every voice whose data is in `files`. Voices stored as separate files other than the default are optional files. */
  voices: readonly LocalTtsVoice[]
  /**
   * Most workers to run at once, for models whose loaded copy is large and that already voice
   * faster than real time on one worker. Two when unset.
   */
  maxWorkers?: number
}

/** Kokoro: natively through the voice engine, or through kokoro-js (transformers.js) on WebAssembly. */
export interface KokoroTtsModel extends LocalTtsModelBase {
  runtime: 'kokoro'
  /** transformers.js dtype that selects the ONNX file in `files`. */
  dtype: 'q8'
}

/** KittenTTS: one ONNX graph, espeak phonemes, and all voices in one `.npz` file. */
export interface KittenTtsModel extends LocalTtsModelBase {
  runtime: 'kitten'
  /** `config.json` with the voice aliases and per-voice speed priors. */
  config: string
  /** The ONNX graph. */
  model: string
  /** `.npz` archive holding one style matrix per voice. */
  voicesFile: string
}

/** Supertonic: four ONNX graphs (duration, text encoder, flow-matching vector estimator, vocoder) and one style file per voice. */
export interface SupertonicTtsModel extends LocalTtsModelBase {
  runtime: 'supertonic'
  durationPredictor: string
  textEncoder: string
  vectorEstimator: string
  vocoder: string
  /** `tts.json` with the audio and latent sizes. */
  config: string
  /** `unicode_indexer.json`, the character to id table. */
  indexer: string
  /** Folder of `<voice id>.json` style files. */
  voiceStyles: string
}

/** Pocket TTS: four ONNX graphs, a unigram tokenizer, and the voices as precomputed model states in one file. */
export interface PocketTtsModel extends LocalTtsModelBase {
  runtime: 'pocket'
  id: PocketTtsModelId
  /** The language the weights were trained for; numbers are spelled out in English words only for `en`. */
  language: PocketTtsLanguage
  /** `bundle.json`: sampling settings, text rules and the state layout of the graphs. */
  bundle: string
  tokenizer: string
  /** `voices.bin` with every voice. */
  voicesFile: string
  textConditioner: string
  flowLmMain: string
  flowLmFlow: string
  mimiDecoder: string
}

/** Phonon: two ONNX graphs (flow language model, Mimi decoder), a unigram tokenizer, and one raw float32 file per voice. */
export interface PhononTtsModel extends LocalTtsModelBase {
  runtime: 'phonon'
  /** `config.json`, whose `phonon` section holds the sampling settings and state layout. */
  config: string
  tokenizer: string
  flowLm: string
  mimiDecoder: string
  /** Folder of `<voice id>.bin` files, float32 `[1, 512, frames]`. */
  voicesDir: string
}

/** The model families Mousse can run; each runtime has its own worker. */
export type LocalTtsModel = KokoroTtsModel | KittenTtsModel | SupertonicTtsModel | PocketTtsModel | PhononTtsModel

/**
 * Kokoro's English voices as listed by kokoro-js, best graded first within each accent. The id
 * prefix gives the accent (`a` American, `b` British) and the voice (`f` female, `m` male).
 */
const KOKORO_VOICES: readonly LocalTtsVoice[] = (
  [
    ['af_heart', 'Heart'], ['af_bella', 'Bella'], ['af_nicole', 'Nicole'], ['af_aoede', 'Aoede'], ['af_kore', 'Kore'],
    ['af_sarah', 'Sarah'], ['af_alloy', 'Alloy'], ['af_nova', 'Nova'], ['af_sky', 'Sky'], ['af_jessica', 'Jessica'],
    ['af_river', 'River'], ['am_fenrir', 'Fenrir'], ['am_michael', 'Michael'], ['am_puck', 'Puck'], ['am_echo', 'Echo'],
    ['am_eric', 'Eric'], ['am_liam', 'Liam'], ['am_onyx', 'Onyx'], ['am_santa', 'Santa'], ['am_adam', 'Adam'],
    ['bf_emma', 'Emma'], ['bf_isabella', 'Isabella'], ['bf_alice', 'Alice'], ['bf_lily', 'Lily'], ['bm_george', 'George'],
    ['bm_fable', 'Fable'], ['bm_lewis', 'Lewis'], ['bm_daniel', 'Daniel']
  ] as const
).map(([id, name]) => ({
  id,
  label: `${name}, ${id[0] === 'a' ? 'American' : 'British'} ${id[1] === 'f' ? 'female' : 'male'}`
}))

/**
 * Kokoro v1.0 ONNX weights from `onnx-community/Kokoro-82M-v1.0-ONNX`, the repository loaded by
 * the official `kokoro-js` package (hexgrad/kokoro). The q8 model runs on CPU, in the native voice
 * engine or through WebAssembly.
 */
export const KOKORO_82M: KokoroTtsModel = {
  id: 'kokoro-82m',
  label: 'Kokoro 82M',
  description: 'English voices',
  compare: { languages: { count: 1, name: 'English' } },
  parameters: '82M',
  license: 'Apache-2.0',
  homepage: 'https://huggingface.co/hexgrad/Kokoro-82M',
  repo: 'onnx-community/Kokoro-82M-v1.0-ONNX',
  revision: '1939ad2a8e416c0acfeecc08a694d14ef25f2231',
  runtime: 'kokoro',
  dtype: 'q8',
  defaultVoice: 'af_heart',
  voices: KOKORO_VOICES,
  files: [
    { path: 'config.json', size: 44, sha256: 'df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f' },
    { path: 'tokenizer.json', size: 3497, sha256: '77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34' },
    { path: 'tokenizer_config.json', size: 113, sha256: 'be1cb066d6ef6b074b3f15e6a6dd21ac88ff3cdaedf325f0aaed686c70f75d20' },
    { path: 'onnx/model_quantized.onnx', size: 92361116, sha256: 'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478' },
    { path: 'voices/af_heart.bin', size: 522240, sha256: 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b' },
    { path: 'voices/af_bella.bin', size: 522240, sha256: 'f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b', optional: true },
    { path: 'voices/af_nicole.bin', size: 522240, sha256: 'cd2191ab31b914ed7b318416b0e4440fdf392ddad9106a060819aa600a64f59a', optional: true },
    { path: 'voices/af_aoede.bin', size: 522240, sha256: '4a004c33430762e2461eedb2013fad808ef4ab3121f5300f554476caf58d8361', optional: true },
    { path: 'voices/af_kore.bin', size: 522240, sha256: '9be5221b6a941c04b561959b8ff0b06e809444dcc4ab7e75a7b23606f691819e', optional: true },
    { path: 'voices/af_sarah.bin', size: 522240, sha256: '4409fbc125afabacc615d94db5398d847006a737b0247d6892b7a9a0007a2f0a', optional: true },
    { path: 'voices/af_alloy.bin', size: 522240, sha256: 'c4a6b876047fd7fb472edf4ebd63cfac7c3b958a7cae7c106e8f038ca6308c45', optional: true },
    { path: 'voices/af_nova.bin', size: 522240, sha256: '18778272caa0d0eebaea251c35fd635f038434f9eee5e691d02a174bd328414f', optional: true },
    { path: 'voices/af_sky.bin', size: 522240, sha256: '4435255c9744f3f31659e0d714ab7689bf65d9e77ec1cce060f083912614f0b9', optional: true },
    { path: 'voices/af_jessica.bin', size: 522240, sha256: 'a240a5e3c15b43563d6e923bdca8ef5613a23471d9b77653694012435df23bd8', optional: true },
    { path: 'voices/af_river.bin', size: 522240, sha256: '00a2bcf82b1d86e8f19902ede58c65ccf6c0e43b44b7d74fad54e5d8933c9c30', optional: true },
    { path: 'voices/am_fenrir.bin', size: 522240, sha256: 'c27989f741f7ee34d273a39d8a595cc0837d35f5ced9a29b7cc162614616df43', optional: true },
    { path: 'voices/am_michael.bin', size: 522240, sha256: '1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1', optional: true },
    { path: 'voices/am_puck.bin', size: 522240, sha256: 'fcf73c989033e9233e0b98713eca600c8c74dcc1614b37009d5450ff4a2274a0', optional: true },
    { path: 'voices/am_echo.bin', size: 522240, sha256: '3968b92c3c4cd1c4416dbded36c13eaa388a90d5788d02a13e4d781f5f8cf3c3', optional: true },
    { path: 'voices/am_eric.bin', size: 522240, sha256: 'e8b5be17edd1e3636901ce7598baafe2dc8dd8ff707a0c23bf9e461add7e2832', optional: true },
    { path: 'voices/am_liam.bin', size: 522240, sha256: '52403be32fd047c6a44517cb0bcd6b134f2a18baa73e70ef41651e0eab921ade', optional: true },
    { path: 'voices/am_onyx.bin', size: 522240, sha256: 'da5d135b424164916d75a68ffb4c2abce3d7d5ccc82dd1ee6cf447ce286145e6', optional: true },
    { path: 'voices/am_santa.bin', size: 522240, sha256: '61150cf726ab6c5ed7a99f90a304f91f5a72c00c592e89ec94e5df11c319227a', optional: true },
    { path: 'voices/am_adam.bin', size: 522240, sha256: '162b035ed91cfc48b6046982184c645f72edcdd1b82843347f605d7bf7b15716', optional: true },
    { path: 'voices/bf_emma.bin', size: 522240, sha256: '669fe0647f9dd04fcab92f1439a40eeb4c8b4ab1f82e4996fe3d918ce4a63b73', optional: true },
    { path: 'voices/bf_isabella.bin', size: 522240, sha256: '3754352c4aaa46d17f27654ab7518d65b62ad6163a0f55a5f4330c2da2c4e94f', optional: true },
    { path: 'voices/bf_alice.bin', size: 522240, sha256: '08afa6ba24da61ea5e8efa139e5aadc938d83f0a6da5a900adaf763ac1da5573', optional: true },
    { path: 'voices/bf_lily.bin', size: 522240, sha256: '5e0ee32ebe64a467124976b14e69590746f1c4ce41a12b587a50c862edfea335', optional: true },
    { path: 'voices/bm_george.bin', size: 522240, sha256: 'c4b235a4c1f2cd3b939fed08b899ce9385638b763f7b73a59616c4fc9bd6c9bc', optional: true },
    { path: 'voices/bm_fable.bin', size: 522240, sha256: 'f889083196807b4adb15e9204252165f503b8d33d3982e681c52443c49d798f1', optional: true },
    { path: 'voices/bm_lewis.bin', size: 522240, sha256: 'b8f671cef828c30e66fdf0b0756a76bba58f6bb3398cbbf27058642acbcedb97', optional: true },
    { path: 'voices/bm_daniel.bin', size: 522240, sha256: '6b3194bbceffb746733cbc22c8f593dd44e401a71d53895a2dca891bc595a1e8', optional: true }
  ]
}

/**
 * KittenTTS 0.8 voices, by the names the model's `config.json` gives them. The name maps to the
 * voice's matrix in `voices.npz` (Bella is `expr-voice-2-f`, and so on).
 */
const KITTEN_VOICES: readonly LocalTtsVoice[] = [
  ['Bella', 'female'], ['Jasper', 'male'], ['Luna', 'female'], ['Bruno', 'male'],
  ['Rosie', 'female'], ['Hugo', 'male'], ['Kiki', 'female'], ['Leo', 'male']
].map(([id, gender]) => ({ id, label: `${id}, ${gender}` }))

/**
 * KittenTTS 0.8 (KittenML), a StyleTTS 2 model with espeak phonemes. English only, 24 kHz. The
 * mini and micro graphs are float32; the nano graph is the int8 build from
 * `kitten-tts-nano-0.8-int8`. All three share the same eight voices.
 */
const kittenModel = (
  id: LocalTtsModelId,
  label: string,
  parameters: string,
  repo: string,
  revision: string,
  model: LocalModelFile,
  config: LocalModelFile,
  voicesFile: LocalModelFile
): KittenTtsModel => ({
  id,
  label,
  description: 'English voices',
  compare: { languages: { count: 1, name: 'English' } },
  parameters,
  license: 'Apache-2.0',
  homepage: `https://huggingface.co/${repo}`,
  repo,
  revision,
  runtime: 'kitten',
  config: config.path,
  model: model.path,
  voicesFile: voicesFile.path,
  defaultVoice: 'Bella',
  voices: KITTEN_VOICES,
  files: [config, model, voicesFile]
})

export const KITTEN_TTS_MINI: KittenTtsModel = kittenModel(
  'kitten-tts-mini',
  'Kitten TTS Mini',
  '80M',
  'KittenML/kitten-tts-mini-0.8',
  'c02725660cea441db4c383af69f1f26f5cd00947',
  { path: 'kitten_tts_mini_v0_8.onnx', size: 78268016, sha256: '0f5bbae4fc4800c98dbc544a87ecfa79510de2fb8222db30d12e5bfe9177df91' },
  { path: 'config.json', size: 470, sha256: '6b160bc9b19e24ecb21e84bc14f8a7da21fdf47ec72d42450bc5cf514b61804a' },
  { path: 'voices.npz', size: 3278902, sha256: '40ad2638952b77b7b2f30127e2608e169fc69dd256b53bd8aaa3409a33193c42' }
)

export const KITTEN_TTS_MICRO: KittenTtsModel = kittenModel(
  'kitten-tts-micro',
  'Kitten TTS Micro',
  '40M',
  'KittenML/kitten-tts-micro-0.8',
  '1ccf72b2c2048fd17efac7de2fab32d10e225084',
  { path: 'kitten_tts_micro_v0_8.onnx', size: 41384970, sha256: '95481626fee1ba70ce683e69c534fc7cb38433c46ce42d3abbeafb4b9f1a4123' },
  { path: 'config.json', size: 473, sha256: '1f0bd2208348f9211cb0da64fcd1536eb28228571cc6b09e767eb6e203a0a532' },
  { path: 'voices.npz', size: 3278902, sha256: '112710c1be8ad0e967c190fb0fd95cbe5848ec4791b93209f20b28b7da20dac1' }
)

export const KITTEN_TTS_NANO: KittenTtsModel = kittenModel(
  'kitten-tts-nano',
  'Kitten TTS Nano',
  '15M',
  'KittenML/kitten-tts-nano-0.8-int8',
  '84781d74e29ee25217551556398b42f80593a813',
  { path: 'kitten_tts_nano_v0_8.onnx', size: 24369971, sha256: 'f7b0afcbee92870b32b8e0276d855b954dc25470c9f051b376ac7eee537c76fc' },
  { path: 'config.json', size: 688, sha256: 'b66006ccbeccd4de5fc3c9272059c47f5725df7215fd889785c03602652fab64' },
  { path: 'voices.npz', size: 3278902, sha256: '8aa7cee235abb0739cb51e6559685f65a4dacd95568833d05699b1633f519b3f' }
)

/**
 * Supertonic 3 (Supertone), 31 languages at 44.1 kHz. The weights are the public ONNX assets,
 * pinned in the archive repository that Supertone moved them to; `Supertone/supertonic-3` holds
 * the same files. Mousse always asks for the language-agnostic `na` tag, so every voice speaks
 * any of the supported languages. The weights are under OpenRAIL-M; the example code is MIT.
 */
export const SUPERTONIC_3: SupertonicTtsModel = {
  id: 'supertonic-3',
  label: 'Supertonic 3',
  description: '31 languages',
  compare: { languages: { count: 31 } },
  parameters: '99M',
  license: 'OpenRAIL-M',
  homepage: 'https://huggingface.co/Supertone/supertonic-3',
  repo: 'supertone-oss-archive/supertonic-3',
  revision: 'aafc6e32416a594460b32413efc49d7fe4ce6d46',
  runtime: 'supertonic',
  // One loaded copy peaks near 1.5 GB and voices about 1.15x real time, so one worker keeps up.
  maxWorkers: 1,
  durationPredictor: 'onnx/duration_predictor.onnx',
  textEncoder: 'onnx/text_encoder.onnx',
  vectorEstimator: 'onnx/vector_estimator.onnx',
  vocoder: 'onnx/vocoder.onnx',
  config: 'onnx/tts.json',
  indexer: 'onnx/unicode_indexer.json',
  voiceStyles: 'voice_styles',
  defaultVoice: 'F1',
  voices: ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5'].map((id) => ({ id, label: `${id}, ${id[0] === 'F' ? 'female' : 'male'}` })),
  files: [
    { path: 'onnx/tts.json', size: 8253, sha256: '42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09' },
    { path: 'onnx/unicode_indexer.json', size: 277676, sha256: '9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f' },
    { path: 'onnx/duration_predictor.onnx', size: 3700147, sha256: 'c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db' },
    { path: 'onnx/text_encoder.onnx', size: 36416150, sha256: 'c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff' },
    { path: 'onnx/vector_estimator.onnx', size: 256534781, sha256: '883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c' },
    { path: 'onnx/vocoder.onnx', size: 101424195, sha256: '085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba' },
    { path: 'voice_styles/F1.json', size: 292046, sha256: 'bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2' },
    { path: 'voice_styles/F2.json', size: 292423, sha256: '7c722c6a72707b1a77f035d67f0d1351ba187738e06f7683e8c72b1df3477fc6', optional: true },
    { path: 'voice_styles/F3.json', size: 290794, sha256: '12f6ef2573baa2defa1128069cb59f203e3ab67c92af77b42df8a0e3a2f7c6ab', optional: true },
    { path: 'voice_styles/F4.json', size: 291808, sha256: 'c2fa764c1225a76dfc3e2c73e8aa4f70d9ee48793860eb34c295fff01c2e032b', optional: true },
    { path: 'voice_styles/F5.json', size: 291479, sha256: '45966e73316415626cf41a7d1c6f3b4c70dbc1ba2bee5c1978ef0ce33244fc8d', optional: true },
    { path: 'voice_styles/M1.json', size: 291748, sha256: 'e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b', optional: true },
    { path: 'voice_styles/M2.json', size: 292055, sha256: 'b76cbf62bac707c710cf0ae5aba5e31eea1a6339a9734bfae33ab98499534a50', optional: true },
    { path: 'voice_styles/M3.json', size: 290198, sha256: 'ea1ac35ccb91b0d7ecad533a2fbd0eec10c91513d8951e3b25fbba99954e159b', optional: true },
    { path: 'voice_styles/M4.json', size: 291522, sha256: 'ca8eefad4fcd989c9379032ff3e50738adc547eeb5e221b82593a6d7b3bac303', optional: true },
    { path: 'voice_styles/M5.json', size: 291469, sha256: 'dd22b92740314321f8ae11c5e87f8dd60d060f15dd3a632b5adf77f471f77af2', optional: true }
  ]
}

/**
 * Pocket TTS voices, as Kyutai names them (characters of Les Miserables). Every language package
 * has the same eight names; each is that language's own recording of the voice state.
 */
const POCKET_VOICES: readonly LocalTtsVoice[] = [
  ['alba', 'Alba', 'female'], ['azelma', 'Azelma', 'female'], ['cosette', 'Cosette', 'female'], ['eponine', 'Eponine', 'female'],
  ['fantine', 'Fantine', 'female'], ['javert', 'Javert', 'male'], ['jean', 'Jean', 'male'], ['marius', 'Marius', 'male']
].map(([id, name, gender]) => ({ id, label: `${name}, ${gender}` }))

const POCKET_REPO = 'Alias-Alias/pocket-3-3-0-tts-onnx'
const POCKET_REVISION = '71a4d6d11a76e26b98709fa163477c77d16bdbdb'

/** Sizes and hashes of the files every language package shares in shape; the graphs differ per language. */
interface PocketPackage {
  language: PocketTtsLanguage
  name: string
  bundle: Pick<LocalModelFile, 'size' | 'sha256'>
  tokenizer: Pick<LocalModelFile, 'size' | 'sha256'>
  flowLmFlow: string
  flowLmMain: string
  mimiDecoder: string
  textConditioner: string
  voices: string
}

const POCKET_PACKAGES: readonly PocketPackage[] = [
  {
    language: 'en', name: 'English',
    bundle: { size: 13438, sha256: 'ccbb828d6dceee19688ee6eee884bb8de16edcc0f21fac5ed713a8739d978b2e' },
    tokenizer: { size: 245020, sha256: 'f498428e1eafee50492f7be13dc9bfafcfc12e508cd0eb1b01c92ecd5d8c6687' },
    flowLmFlow: '7edfcbccb1d40a84b2b59ac1e921963287471ff0cb266603d7fd4282a131d716',
    flowLmMain: 'c9328891492caaa7580284d81d47d01679f570f297023d68fc4c7ce503113dc8',
    mimiDecoder: 'b27d1c38b96947a08bc54a7b660b553866a47b3b368b2170b89b09f5c7f35b56',
    textConditioner: 'a060f0926e87a12309c54a681dde9daba8e32821e1e2348224fd6c30a3a7a28b',
    voices: '720343118b8ec5177397d3898d43b0d13c7948f76794956610e5f0e795100cf1'
  },
  {
    language: 'fr', name: 'French',
    bundle: { size: 13638, sha256: '0894c2fc533b0a94d1f120fa9f959f4125ccff2443ac5362925989a5fcdd7fae' },
    tokenizer: { size: 246403, sha256: '6211acffe9cb95172f71f0051f18e26ea305b2b32ea00b331ee976551c70887f' },
    flowLmFlow: '8c72996bdcae9ea4a981b6afc0a40986523525aaa5491c09ef9546c14becd272',
    flowLmMain: '1c6611cc3d524843e990e3abfdc15ce84f16f7a9250b5970b0255df4759fe70b',
    mimiDecoder: 'd7b00abae02b2916f0be6d42bfbe14e87e0b4f1aaa25b1d5778a1f128edb6bb6',
    textConditioner: '6127b51df140da0123123aa929a9453fc9a63a7cfebdc33f8a1f3fb46c5f2139',
    voices: 'a43532290caa733c6670bc52427f0ed9f709c43867049f3e511f85568fcf9c5c'
  },
  {
    language: 'de', name: 'German',
    bundle: { size: 13623, sha256: '7e43fa70568f3a1800a7dfeab6b3f97e2b5f1ff682c11db9cf22103d53f5fea5' },
    tokenizer: { size: 245966, sha256: '2d77849811e3d1b6ae80e5b11b203f57e1847901104d8a0573b34f46f8dddb53' },
    flowLmFlow: '6198087a456287420d14b98083cd534bee3e92fa107dca1324f03a27c65c8315',
    flowLmMain: '96cb9a628438ca4b26d7ed3160d79bd8ad2e0f097d08a8faea95e00c944ea84e',
    mimiDecoder: '3d0f9574384d73c91404514b933e239333d9580bc42c8fcc161e5402ff67d6b9',
    textConditioner: '0479f6bc635fedf130086c357d013a6a0c54568b301d9b255ffd67d732965378',
    voices: 'a45485ca28c8f046f6e45089d7b01ea45e9a2d36f1ac4cb0947a956b27f4a70d'
  },
  {
    language: 'es', name: 'Spanish',
    bundle: { size: 13654, sha256: '196151a61b907afb2b0ccb4570a4c39993de69d705b371d38ae459120f6aac23' },
    tokenizer: { size: 246610, sha256: '9ade09bbdc64ab2b59952b90773fa0890b780ece4fd5aef0d36a00c6ad5f0531' },
    flowLmFlow: 'b3f028c3cdd909ffa10dffa8055edc9147f273e43bda852733e6a4a36cc3d292',
    flowLmMain: 'f37c8b4a2409de010f638529daf947b863396a78b8b659a77ed6e35362174629',
    mimiDecoder: 'f2f1b6e380a6388557768534d24036cb8b549b9f4eb49bedbb7ed3c4fb06336a',
    textConditioner: '8e98c0abd4ba06fde1db0decb75e3b211e6097ba15854fc9266aa1d16feaeae4',
    voices: '49a8e4d3562074a1e8d041edb4fad3877b327daf4cd898893ff10273216ae178'
  },
  {
    language: 'it', name: 'Italian',
    bundle: { size: 13624, sha256: '5dce446b175a8b9fd8766bde7ce3ee15fb396f2228b77777028c26eb88acfc4f' },
    tokenizer: { size: 246586, sha256: '4bc1c0d4d54f9480183e94c94cfabf74fd89b0912537d4ef607d1982c4a381ec' },
    flowLmFlow: 'b4da5f938b81d895eee0a8c6267162c6466382b761114affb96049db9e649431',
    flowLmMain: '80c1ebae13a0033f7746f2b7a886e3d7fa3523c9d7be2122bec9412ad82c46b8',
    mimiDecoder: 'c258c72d1b8079eb16a08fc9c6a255e918d897f53f784abcb5eaae2f3a0e9344',
    textConditioner: 'f716f278fa279495889fbe8f4426da68d4ca5112b962121991ec8fed002ff090',
    voices: 'cf8f292f5d91d887f8370ebbd4329928421a87f564d475f53a7d456bf144acac'
  },
  {
    language: 'pt', name: 'Portuguese',
    bundle: { size: 13624, sha256: '4b23a635bd375e5d476416cc960ad7488aabd4441aea2861eaf54d98734ea34b' },
    tokenizer: { size: 247014, sha256: 'b33e269f7f042a763080d71ba087d74d2f6759674b238a723c028e436b1a25ab' },
    flowLmFlow: 'f2e2a3da0fb5c1e6b472f1921459f7e6c051fa54c25e08186b46d559d620b379',
    flowLmMain: '15357eb39cbd574bc4193fef960d6b332a861c84bfcf99e9417316bac129d1d8',
    mimiDecoder: '6974a4330bbbfe91fcc46084b26e769c8eefd6121bd3ad42e84861f9f05854b2',
    textConditioner: '22ee9182a3dadc37ba06cdf3ff9c0e0ac0622f006a2eb29d2f5e0a13ba642d3e',
    voices: '402d569dcb5d25c5b93cae6995d6d4d499cf1bfc591ed8edf2ce50547a8b3651'
  },
  {
    language: 'nl', name: 'Dutch',
    bundle: { size: 13624, sha256: '48581badbfe176db6df37ac0f784893fe2c681ae1e845263c4cd36106d8c1705' },
    tokenizer: { size: 245206, sha256: 'e6f610b98c427641b4ab0e1024dca7843e3d6b620871a14b204932e42c5a1736' },
    flowLmFlow: 'd0b3e7da6ef29c0c0a2e6f721b9c3b3835b93c3f3f2854f5882e11222f7450ea',
    flowLmMain: 'b6ae39189f6881ec0d87fa50ac690db239c6759c110e179714752b8b5d36e75c',
    mimiDecoder: '2cf5feebf7ba7486491c87a49036b0afae3093546aff3f5a46ec5e967b6c3ca5',
    textConditioner: '3bd2960e2ea136a8f870149f4238789f6dbcc54c1b643a4639b7be028e52fbb2',
    voices: '1e7f812d5824a931fef68337291896bd88521c9f031d545877e7f46b144ed38c'
  }
]

/** Sizes shared by every language package: the quantized graphs and the voices file have the same shapes. */
const POCKET_SIZES = { flowLmFlow: 10040048, flowLmMain: 76397201, mimiDecoder: 22638621, textConditioner: 16388338, voices: 52404520 }

/**
 * Pocket TTS (Kyutai) 3.3.0 as exported to INT8 ONNX by Alias-Alias for browsers and native
 * runtimes, pinned to one commit of that repository. The export keeps Kyutai's official weights
 * and voices (CC BY 4.0); the repository records the source revisions and checksums. English plus
 * six more languages, each a separate package of about 180 MB. Pocket TTS has no speed control, so
 * Mousse changes the pace of the finished audio instead.
 */
const pocketModel = (pack: PocketPackage): PocketTtsModel => {
  const path = (name: string): string => `${pack.language}/${name}`
  return {
    id: `pocket-tts-${pack.language}`,
    label: `Pocket TTS ${pack.name}`,
    description: `${pack.name} voices`,
    compare: { languages: { count: 1, name: pack.name } },
    parameters: '100M',
    license: 'CC-BY-4.0',
    homepage: 'https://huggingface.co/kyutai/pocket-tts',
    repo: POCKET_REPO,
    revision: POCKET_REVISION,
    runtime: 'pocket',
    language: pack.language,
    bundle: path('bundle.json'),
    tokenizer: path('tokenizer.json'),
    voicesFile: path('voices.bin'),
    textConditioner: path('text_conditioner_int8.onnx'),
    flowLmMain: path('flow_lm_main_int8.onnx'),
    flowLmFlow: path('flow_lm_flow_int8.onnx'),
    mimiDecoder: path('mimi_decoder_int8.onnx'),
    defaultVoice: 'alba',
    voices: POCKET_VOICES,
    files: [
      { path: path('bundle.json'), ...pack.bundle },
      { path: path('tokenizer.json'), ...pack.tokenizer },
      { path: path('text_conditioner_int8.onnx'), size: POCKET_SIZES.textConditioner, sha256: pack.textConditioner },
      { path: path('flow_lm_main_int8.onnx'), size: POCKET_SIZES.flowLmMain, sha256: pack.flowLmMain },
      { path: path('flow_lm_flow_int8.onnx'), size: POCKET_SIZES.flowLmFlow, sha256: pack.flowLmFlow },
      { path: path('mimi_decoder_int8.onnx'), size: POCKET_SIZES.mimiDecoder, sha256: pack.mimiDecoder },
      { path: path('voices.bin'), size: POCKET_SIZES.voices, sha256: pack.voices }
    ]
  }
}

export const POCKET_TTS_MODELS: readonly PocketTtsModel[] = POCKET_PACKAGES.map(pocketModel)

/**
 * Phonon 31M's voices designed in English, from `voices/voices.jsonl`: American and British voices
 * and a set of story characters. The repository also has voices designed in other languages; the
 * model speaks English with every one of them, so they are left out of the list.
 */
const PHONON_VOICE_FILES: ReadonlyArray<readonly [id: string, name: string, kind: string, sha256: string]> = [
  ['NbpkqMVS3CJeq2j8', 'Zoey', 'American female', '2023c0fddede488a609b911803345ebc333b406fbfb39d3444fae5c7459000db'],
  ['NIWIOv5vTi5eRMj8', 'Juniper', 'American female', '762de2a472be583d3e358ad1c1e3fca0e16e7d0be7c96c70ff5116ce7437e633'],
  ['vjFyp2BcCyTlUmYb', 'Everly', 'American female', 'a2bbd50a8587c0236c0d84ed81e10d91bce89ff92bb6604f830c4dcc0fc294e2'],
  ['4SZHfMpw-p46Ywgs', 'Harper', 'American female', '331b969dbe31746edfdff9937fa8c27029d21c1fb3f41a6aa3dee6def0d17ce2'],
  ['bXwrkHhURL1VFJdG', 'Hadley', 'American female', '6c0812d2a2da1659202b46b8e08c68708a6ba30cf684ffc05737a1e7eda01383'],
  ['nGzMHMPAWGaJFHOo', 'Delia', 'American female', 'a5e6eadb0436a229373833fe0cb790d3317e04ab227d4c8fbd2e3e68411dd329'],
  ['LMDIYE0Oa377Qh6Z', 'Easton', 'American male', '6467e69cb22525b9a2784f661a543c0b018cba655ccc30be2e153ed2ac0f30ef'],
  ['40QrMVgAxFiUnP9f', 'Micah', 'American male', '186b193668d0e53f7570d24aa0f68609b6111208740eede15c15d52861c0457a'],
  ['0zLApsZfVLLNaEGl', 'Trevor', 'American male', 'fc996d45cca76d38aa33f9cbedf5ac9c70bd692029287c8d4c49bc2a06b90206'],
  ['_6Aslh2DxfmnRLmP', 'Russell', 'American male', 'c1d99829cddde28781e82aa81f020fb33a529b79c980406e0e03fb57f3dc1e08'],
  ['qIxlZ7Ei8KvWlyQH', 'Preston', 'American male', '1b81d1228569972a7abeb81a854d34f18f37c1f6f7243a02b31c184308ebbae7'],
  ['d9XCyhjo4JhkHF1d', 'Miles', 'American male', 'ab542932f553e16be04d530ea2cddf1fbfc655d13074343d416bb76efaee86ae'],
  ['6PWnV0Nq4wu7RVBT', 'Maeve', 'British female', 'f00756d86bcd873c0ab3c240a52a7470ac7f02e8cb12718e86d7563ecd9fa932'],
  ['GgfEkEJtxZR7gnpy', 'Freya', 'British female', 'ad1c36dc0e9a601ee13c75a418314263b7555ab44ee4428490c27c36d9b0ffa6'],
  ['uem82D50GRv2Dwma', 'Pippa', 'British female', 'd6f8b84bd21462f3adf3b9a1b867ed01cfb57f7bc07ec000e7745d792f6be6d3'],
  ['y9bQqIDnyxwqK01t', 'Elodie-Rose', 'British female', '67398bd736ee16da7c4311f7810b5e4c31f7470780e36538f1a9ad5574f857ea'],
  ['gDT1nz7Ie36ZhL-C', 'Imogen', 'British female', '3158772a170e412789815f86182f953c8b55abf1d657817b7d0c4fa80498a06c'],
  ['m9MxpY6IUGXtWp76', 'Lottie', 'British female', '4a5e5aa843c7f0435301924a168b02578a532b4bd9e174af8036738214383625'],
  ['X6NceqF285Gr04gb', 'Alfie', 'British male', '58792454eab6b4f10235bec6f37c50794965ad60e24af349acaf784cdae3539b'],
  ['YyKcxPG7iIgS3jsK', 'Hugh', 'British male', 'f73e14157996adc0b4269acbe3d5b6d7d069e814452edd811686aaa913090af4'],
  ['zUCxzrOrugTSis03', 'Edwin', 'British male', '4c24cb5301e5a0412d4db3161f76b710f6674b25226c9ea6851c900873c7c0fb'],
  ['JOW0vchyswkQUMDS', 'Spencer', 'British male', '40de871900a04e3ba8ca5c4cb2cbff899d2c1f0e763584758fb775f0a641c99d'],
  ['dME3IWyZBvmh1n1q', 'Toby', 'British male', '235d93042993b414466b634d85a819525962f4eabd49f6b72bc04dcc452b493b'],
  ['Zn7g6NxLqXlJb7Qi', 'Teddy', 'British male', 'b9e3ac95e09b85eea9bf92b79ac498bea93ab8c3c6e1402e14af5968bdcc0f14'],
  ['gfP44RlHwr2kEwk7', 'Bryony', 'British female', '03e842cf581b6ca3071706e8314c5536dc9b0b649aef602477100e6c22406bd2'],
  ['xPDpsV3F592srkjA', 'Captain Silas Blackwater', 'character', '912924e4e01b22611359e2410242a97b8144dc7b7303f848e7bfce766f720d01'],
  ['nOykTmcH9ydsGGIc', 'Morwenna of the Deep', 'character', 'a722d2c1add8deb449126e573cd07a09d5412df62fc171f71ec9121a46819323'],
  ['lX3LavMNdlIbgEHH', 'Old Mortlake', 'character', '7a283d9b61198604ad9b63109b60286988dc89b4f5bf449a3dea673f7f98eff5'],
  ['dGyGDKo2osj7h3s7', 'Azgorath', 'character', '500fcf0eac0af082f35da94cd5ddd52908ca1ec81f9e57ac3445fa864f0bea63'],
  ['cXoIXJ2llS8S0WOW', 'Fennick the Young Elf', 'character', '1c29ad1330431a1e575abe8f8e4202e424219ec359a166743f69f2167d8ecb1f'],
  ['GXaSqMEmOg12OIYb', 'The Thing Under the Stairs', 'character', 'dec73768fcc4d11c6d41b4abe59eb297e0c033c9b7a039ae26729e049a069387'],
  ['xO8xQo3BrB8FuI6J', 'Vyrmathrax the Ancient', 'character', '83a6971ff65e789a539f06fe6e70b65a0376ceb89bfb4c5c45b5f776a2c47556'],
  ['cYtsRSxV5q9IMehn', 'Grub the Ogre', 'character', '1b7bad4d3a81d7ad1dd3117166df6fd5a94a75db2f1e3431451bda3aaedef89b'],
  ['gSgG5Tor0GPEnqzC', 'Master Aldric', 'character', '7d092280b59854b57ca6bd8775203dd9bd54b09983bcc9975cc4bdfb2488ded7'],
  ['NIWoEurJHMJjyUTe', 'The Snow Queen', 'character', '9a1eab420fa3bc69962fe9db70a256eeb0ebad7f37a90acb6eb001e106227038'],
  ['y2eiKxtQo2B67deU', 'Sir Bramwell', 'character', '1b2d2326e4d9de2bbcf9d15a7aa4f1959636c455c048f3d529482b14a9d4d5c8'],
  ['QXNr0SvkukLB4wPq', 'Fairy Godmother', 'character', '216361b1ee1bf207a54d6f69e2ca7006856bef7f479ef3b76ea904a1069e9da8'],
]

/**
 * Phonon 31M English (Gradium), a smaller relative of Pocket TTS, in the fp32 ONNX export of
 * `onnx-community/phonon-31m-en-ONNX`, which its card measures as the fastest on WebAssembly. The
 * commit pinned is the last one with single-file graphs (`flow_lm.onnx`, `mimi_decoder.onnx`).
 * Weights and voices are Apache-2.0. `voices/default.bin` is the voice the original runtime uses.
 * Phonon has no speed control, so Mousse changes the pace of the finished audio instead.
 */
export const PHONON_31M_EN: PhononTtsModel = {
  id: 'phonon-31m-en',
  label: 'Phonon 31M',
  description: 'English voices',
  compare: { languages: { count: 1, name: 'English' } },
  parameters: '31M',
  license: 'Apache-2.0',
  homepage: 'https://huggingface.co/gradium/phonon-31m-en',
  repo: 'onnx-community/phonon-31m-en-ONNX',
  revision: '4f0cda7c60dddb4862d0e68ff9ff60c32ffdc9f4',
  runtime: 'phonon',
  // One copy voices about 9x real time on four threads; a second worker would double the memory and split the threads.
  maxWorkers: 1,
  config: 'config.json',
  tokenizer: 'tokenizer.json',
  flowLm: 'onnx/flow_lm.onnx',
  mimiDecoder: 'onnx/mimi_decoder.onnx',
  voicesDir: 'voices',
  defaultVoice: 'default',
  voices: [{ id: 'default', label: 'Default, female' }, ...PHONON_VOICE_FILES.map(([id, name, kind]) => ({ id, label: `${name}, ${kind}` }))],
  files: [
    { path: 'config.json', size: 4952, sha256: '1c942e652a16d0ff56fb492a248d14d1b603e66427525f085ccb0def71187852' },
    { path: 'tokenizer.json', size: 303009, sha256: '401de2690406fccc33f139921ba2d4fc22784b5c32f52c7b6db33ff0f635bf4a' },
    { path: 'onnx/flow_lm.onnx', size: 120089751, sha256: '27f933db151b81d30606b27f9a490dc9d73d93a4ee302c4f5ac29401fa858974' },
    { path: 'onnx/mimi_decoder.onnx', size: 41267821, sha256: '842ba85dc849f9ed19d2a34dfaed2985fde729de75c7647f6033707454ec1d3d' },
    { path: 'voices/default.bin', size: 256000, sha256: 'd9291d795d2b3b3ca5aaf0d61c44b378918c840824e7c0bc41cfb63e5b0c560b' },
    ...PHONON_VOICE_FILES.map(([id, , , sha256]) => ({ path: `voices/${id}.bin`, size: 256000, sha256, optional: true }))
  ]
}

export const LOCAL_TTS_MODELS: readonly LocalTtsModel[] = [
  KOKORO_82M, KITTEN_TTS_MINI, KITTEN_TTS_MICRO, KITTEN_TTS_NANO, SUPERTONIC_3, PHONON_31M_EN, ...POCKET_TTS_MODELS
]

/** Suggested first in the model dialog. */
export const RECOMMENDED_TTS_MODEL_ID: LocalTtsModelId = 'kokoro-82m'

export function findLocalTtsModel(modelId: string): LocalTtsModel | undefined {
  return LOCAL_TTS_MODELS.find((model) => model.id === modelId)
}

export const localTtsFileUrl: (model: LocalTtsModel, path: string) => string = localModelFileUrl

export const localTtsModelBytes: (model: LocalTtsModel) => number = localModelBytes

export type LocalTtsModelState = LocalModelState

export type LocalTtsModelStatus = LocalModelStatus<LocalTtsModelId>

/**
 * One segment voiced by a native engine slot (Kokoro on the native voice engine main runs), or why
 * it could not be voiced, a cancelled segment included. A slot that stopped rejects instead.
 */
export type NativeSpeechResult = { samples: Float32Array; sampleRate: number } | { error: string }

// ---------------------------------------------------------------------------------------------
// Provider models
// ---------------------------------------------------------------------------------------------

const OPENAI_TTS_VOICES = ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer']
const PLAYAI_VOICES = ['Fritz', 'Arista', 'Atlas', 'Basil', 'Briggs', 'Calum', 'Celeste', 'Cheyenne', 'Chip', 'Cillian', 'Deedee', 'Gail', 'Indigo', 'Mamaw', 'Mason', 'Mikail', 'Mitch', 'Quinn', 'Thunder']

/**
 * Providers whose OpenAI-compatible API serves `POST {baseUrl}/audio/speech`, with the voices of
 * each model id prefix (first match wins). The first voice is the default.
 */
const PROVIDER_TTS_VOICES: Record<string, ReadonlyArray<readonly [prefix: string, voices: readonly string[]]>> = {
  openai: [
    ['gpt-4o-mini-tts', [...OPENAI_TTS_VOICES, 'ballad', 'verse', 'marin', 'cedar']],
    ['', OPENAI_TTS_VOICES]
  ],
  groq: [
    ['playai-tts-arabic', ['Ahmad-PlayAI', 'Amira-PlayAI', 'Khalid-PlayAI', 'Nasser-PlayAI']],
    ['playai-tts', PLAYAI_VOICES.map((name) => `${name}-PlayAI`)],
    ['canopylabs/orpheus-v1-english', ['troy', 'autumn', 'diana', 'hannah', 'austin', 'daniel']],
    ['canopylabs/orpheus', ['troy']]
  ]
}

/** True when a provider catalog id names a text-to-speech model (`tts-1`, `gpt-4o-mini-tts`, ...). */
export function isTtsModelId(modelId: string): boolean {
  return /(^|[/_.-])tts($|[/_.-]|\d)/i.test(modelId) || /(^|\/)orpheus/i.test(modelId)
}

/** The voices Mousse can ask for with this model; empty when the provider model is not supported. */
export function providerTtsVoices(providerId: string, modelId: string): readonly string[] {
  return PROVIDER_TTS_VOICES[providerId]?.find(([prefix]) => modelId.startsWith(prefix))?.[1] ?? []
}

/** The default voice of a provider model, or undefined when the model is not supported. */
export function providerTtsVoice(providerId: string, modelId: string): string | undefined {
  return providerTtsVoices(providerId, modelId)[0]
}

/** `voice` when the model has it, otherwise the model's default voice. */
export function resolveProviderTtsVoice(providerId: string, modelId: string, voice: string | undefined): string | undefined {
  const voices = providerTtsVoices(providerId, modelId)
  return voice && voices.includes(voice) ? voice : voices[0]
}

export interface ProviderTtsModel {
  providerId: string
  providerLabel: string
  modelId: string
  label: string
}

/** TTS models found in the configured providers' model lists that Mousse can synthesize with. */
export function ttsModelsFromProviders(providers: readonly LlmProviderOption[]): ProviderTtsModel[] {
  const out: ProviderTtsModel[] = []
  for (const provider of providers) {
    for (const model of provider.models) {
      if (!isTtsModelId(model.id) || !providerTtsVoice(provider.id, model.id)) continue
      out.push({ providerId: provider.id, providerLabel: provider.label, modelId: model.id, label: model.label })
    }
  }
  return out
}

/** OpenAI's `/audio/speech` input limit; longer text is sent in several requests. */
export const PROVIDER_TTS_MAX_CHARS = 4096
const GROQ_ORPHEUS_MAX_CHARS = 200

const isGroqOrpheus = (providerId: string, modelId: string): boolean =>
  providerId === 'groq' && modelId.startsWith('canopylabs/orpheus')

/** Audio format to request from a provider's `/audio/speech` endpoint. */
export function providerTtsFormat(providerId: string, modelId: string): 'wav' | 'mp3' {
  return isGroqOrpheus(providerId, modelId) ? 'wav' : 'mp3'
}

/** Max characters per `/audio/speech` request for this provider model. */
export function providerTtsMaxChars(providerId: string, modelId: string): number {
  return isGroqOrpheus(providerId, modelId) ? GROQ_ORPHEUS_MAX_CHARS : PROVIDER_TTS_MAX_CHARS
}

/** Inline angle-bracket vocal expression tags supported by Supertonic 3. */
export const SUPERTONIC_EXPRESSION_TAGS = [
  'laugh', 'breath', 'surprise', 'sigh', 'scream', 'throatclear', 'sad', 'angry', 'cough', 'yawn'
] as const

/** Bracketed vocal directions documented for Groq's `canopylabs/orpheus-v1-english` only. */
export const GROQ_ORPHEUS_ENGLISH_DIRECTIONS = [
  'cheerful', 'whisper', 'sad', 'angry', 'excited', 'fearful', 'surprised', 'laugh', 'chuckle', 'sigh',
  'gasp', 'cough', 'sniffle', 'groan', 'yawn', 'dramatic', 'serious', 'calm', 'warm', 'friendly',
  'professionally', 'authoritatively', 'formally', 'confidently', 'casual'
] as const

export interface ProviderSpeechRequest {
  providerId: string
  modelId: string
  text: string
  /** One of `providerTtsVoices`; the model's default voice when missing or unknown. */
  voice?: string
}

export interface ProviderSpeechResult {
  audio: Uint8Array
  mimeType: string
}
