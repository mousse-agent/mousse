import type { RoutedFilesSupport } from '../../shared/bridge/threadFiles'
import type { NodeId } from '../../shared/net'

/**
 * What a message to a thread of computer `node` may carry as files, as this computer knows from that computer's
 * versions (`computers.threadFiles`); undefined when it could not be asked (a Mousse here from before the question, or
 * that computer unreachable), and the send then finds out as it goes.
 */
export async function remoteThreadFiles(node: NodeId): Promise<RoutedFilesSupport | undefined> {
  try {
    const answer = await window.mousse.platformRequest.request<Partial<RoutedFilesSupport>>('computers.threadFiles', { node })
    if (typeof answer?.files !== 'boolean' || typeof answer.videos !== 'boolean') return undefined
    return { files: answer.files, videos: answer.videos }
  } catch {
    return undefined
  }
}
