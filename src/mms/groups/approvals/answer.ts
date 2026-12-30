import type { ApprovalCard } from '../../../shared/groupPermissions'
import { imageTypeOfBytes } from '../../../shared/replyImages'
import { PICTURE_MAX_PIXELS, sharpModule } from '../../pictures/pictureCodec'

export type DraftFile = { name: string; bytes: Uint8Array }
type File = { name: string; base64: string; photo: boolean }
export type Answer = { text: string; files: File[]; nothing?: ApprovalCard['nothing'] }

export function emptyAnswer(nothing: NonNullable<Answer['nothing']>): Answer {
  return { text: '', files: [], nothing }
}

// The card is plain text. Only LF is allowed as a control character.
export function visible(text: string): boolean {
  return typeof text === 'string' && !/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(text.replaceAll('\n', ''))
}

// Allow joiners and variation selectors only inside recognized emoji sequences.
// Inspect a copy so the reviewed, hashed and delivered bytes remain identical.
const answerFormatting = new RegExp('\\t|\\p{RGI_Emoji_ZWJ_Sequence}|\\p{Emoji_Keycap_Sequence}|\\p{Basic_Emoji}', 'gv')

export function visibleAnswer(text: string): boolean {
  return typeof text === 'string' && visible(text.replace(answerFormatting, ''))
}

export function describeFile({ name, base64, photo }: File): ApprovalCard['files'][number] {
  const bytes = Buffer.byteLength(base64, 'base64')
  return photo ? { name, bytes, preview: 'data:image/png;base64,' + base64 } : { name, bytes, hiddenDetails: true }
}

async function prepareFile({ name, bytes }: DraftFile): Promise<File> {
  if (!visible(name) || !name.trim() || /[\\/\n]/.test(name) || !bytes.length) throw new Error('Invalid file')
  if (imageTypeOfBytes(bytes)) {
    const sharp = sharpModule()
    if (!sharp) throw new Error('No photo decoder')
    const image = sharp(Buffer.from(bytes), { limitInputPixels: PICTURE_MAX_PIXELS, failOn: 'error' })
    if (((await image.metadata()).pages ?? 1) > 1) throw new Error('Animated picture')
    // Re-encode before hashing. The preview and delivery use this one copy, never the input path.
    const { data } = await image.rotate().png().toBuffer({ resolveWithObject: true })
    return { name, base64: data.toString('base64'), photo: true }
  }
  // Unknown formats may be photos whose metadata we cannot strip.
  if (!(/\.(txt|md|csv|json)$/i.test(name) && visible(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    || /\.pdf$/i.test(name) && Buffer.from(bytes.subarray(0, 5)).equals(Buffer.from('%PDF-')))) {
    throw new Error('Unsupported file')
  }
  return { name, base64: Buffer.from(bytes).toString('base64'), photo: false }
}

export async function prepareAnswer(text: string, files: DraftFile[], uncapped = false): Promise<Answer> {
  if (!uncapped && (files.length > 10 || [...text].length > 4000)) return emptyAnswer('too_long')
  if (!visibleAnswer(text) || (!text.trim() && !files.length)) return emptyAnswer('failed')
  const answer: Answer = { text, files: [] }
  try {
    for (const file of structuredClone(files)) answer.files.push(await prepareFile(file))
    return answer
  } catch {
    return emptyAnswer('failed')
  }
}
