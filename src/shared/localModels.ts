/**
 * Local speech models: weights downloaded from a pinned Hugging Face revision, verified file by
 * file, and run in the renderer. Read aloud (text-to-speech) and dictation (speech-to-text) each
 * keep their own list; the download, verification and storage rules are shared.
 */

export interface LocalModelFile {
  /** Path inside the Hugging Face repository, e.g. `onnx/model_quantized.onnx`. */
  path: string
  size: number
  sha256: string
  /**
   * Not needed for the model to count as downloaded, such as an extra voice. A full download
   * includes it; otherwise it is fetched and verified the first time it is read.
   */
  optional?: boolean
  /**
   * The repository holds this file packed: `packed.path` is downloaded, checked against its own
   * size and hash, and stored restored as `path` (whose `size` and `sha256` describe the restored
   * bytes). `gzip` is plain gzip; `byte-shuffle-gzip` is gzip over 1 MiB blocks whose four byte
   * planes were split apart.
   */
  packed?: { path: string; size: number; sha256: string; encoding: 'gzip' | 'byte-shuffle-gzip' }
}

export interface LocalModelManifest {
  id: string
  label: string
  description: string
  parameters: string
  license: string
  /** Model card shown to the user. */
  homepage: string
  /** Hugging Face repository the files are downloaded from. */
  repo: string
  /** Pinned commit of `repo`, so every download gets the same verified bytes. */
  revision: string
  files: readonly LocalModelFile[]
  /** One language of a model that comes as a download per language: those with the same `of` show as one model, `name`. */
  pack?: { of: string; name: string; code: string; language: string }
  /**
   * Figures the model window compares. Each is optional: a missing one shows as a dash and a
   * column nobody fills drops out. Only published or measured figures go here, with their source.
   */
  compare?: LocalModelFigures
}

export interface LocalModelFigures {
  /** Languages the model handles; `name` when it is one, e.g. "English". */
  languages?: { count: number; name?: string }
  /** Average English word error rate in percent, from a published benchmark. */
  englishWer?: number
}

export function localModelFileUrl(model: LocalModelManifest, path: string): string {
  return `https://huggingface.co/${model.repo}/resolve/${model.revision}/${path}`
}

/** Bytes the download of `file` transfers: the packed size when the repository packs it. */
export function localModelFileDownloadBytes(file: LocalModelFile): number {
  return file.packed?.size ?? file.size
}

/** Bytes a full download of the model transfers. */
export function localModelBytes(model: LocalModelManifest): number {
  return model.files.reduce((total, file) => total + localModelFileDownloadBytes(file), 0)
}

export type LocalModelState =
  | { status: 'not-downloaded' }
  | { status: 'downloading'; receivedBytes: number; totalBytes: number }
  | { status: 'downloaded' }
  | { status: 'error'; message: string }

export interface LocalModelStatus<Id extends string = string> {
  modelId: Id
  state: LocalModelState
}
