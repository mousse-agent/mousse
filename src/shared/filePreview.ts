/** A drawn preview of a file (a PDF's first page, a video's first frame) as a bot's files folder keeps it. */
export type LocalFilePreview = { pages?: number; width: number; height: number; mimeType: 'image/jpeg' | 'image/png'; data: Uint8Array }
