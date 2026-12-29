import { commentText } from './pullRequestPanelLogic'

/** The boxes of task lists (`- [ ] words`) in a description or comment. No React or store imports. */

const TASK = /(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\][ \t]+(.*)/y

/** The task whose list item starts at `at` of a text: where its mark stands and its words. Null where none does, as for a box written in HTML. */
export function taskAt(text: string, at: number): { mark: number; words: string } | null {
  TASK.lastIndex = at
  const item = TASK.exec(text)
  return item && { mark: at + item[0].indexOf('[') + 1, words: item[2].trim() }
}

const put = (text: string, at: number, mark: string) => text.slice(0, at) + mark + text.slice(at + 1)

/**
 * `body` with one task ticked or not and everything else as it was, HTML comments too. `at` is where the task's item
 * starts in what is drawn of it (`commentText`). Null when that has no other box to draw.
 */
export function withTask(body: string, at: number, done: boolean): string | null {
  const drawn = commentText(body)
  const task = taskAt(drawn, at)
  const mark = done ? 'x' : ' '
  if (!task || (drawn[task.mark] !== ' ') === done) return null
  const wanted = put(drawn, task.mark, mark)
  // What isn't drawn only moves a box further down, and the right one is the box that makes the text drawn what it should be.
  for (let box = body.indexOf('[', task.mark - 1); box >= 0; box = body.indexOf('[', box + 1)) {
    if (body[box + 2] !== ']') continue
    const next = put(body, box + 1, mark)
    if (commentText(next) === wanted) return next
  }
  return null
}
