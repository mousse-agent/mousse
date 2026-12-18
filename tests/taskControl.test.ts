import { describe, expect, it } from 'vitest'
import { TaskQueue } from '../src/mms/tasks/TaskQueue'
import { TaskControlTools } from '../src/mms/tasks/TaskControlTools'

describe('TaskControlTools', () => {
  it('deletes tasks by id, by several ids, and all completed ones, and tells the UI', async () => {
    const queue = new TaskQueue()
    const tools = new TaskControlTools(queue)
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((description) => queue.createTask({ description }))
    queue.update(c.id, { status: 'completed' })
    queue.update(d.id, { status: 'completed' })
    let updates = 0
    queue.on('updated', () => updates++)

    const one = await tools.execute('task_delete', { id: a.id })
    expect(JSON.parse(one.text)).toEqual({ deleted: [a.id], notFound: [] })
    expect(updates).toBe(1)

    const done = await tools.execute('task_delete', { allCompleted: true, ids: ['missing'] })
    expect(JSON.parse(done.text)).toEqual({ deleted: [c.id, d.id], notFound: ['missing'] })
    expect(queue.list().map((t) => t.id)).toEqual([b.id])

    expect((await tools.execute('task_delete', {})).isError).toBe(true)
  })

  it('keeps every task when saving a delete fails', async () => {
    const queue = new TaskQueue()
    const task = queue.createTask({ description: 'keep me' })
    queue.setPersistCallback(() => { throw new Error('disk full') })
    const result = await new TaskControlTools(queue).execute('task_delete', { id: task.id })
    expect(result).toEqual({ text: 'disk full', isError: true })
    expect(queue.list().map((t) => t.id)).toEqual([task.id])
  })
})
