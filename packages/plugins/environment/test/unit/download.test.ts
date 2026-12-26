// “现在全部下载”的状态由最近一个下载任务推出。
import { describe, expect, it } from 'vitest'
import type { Task } from '@cyrano/shared'
import { downloadState } from '../../src/server'

function task(status: Task['status'], extra: Partial<Task> = {}): Task {
  return {
    id: 5,
    type: 'models-download',
    status,
    position: null,
    steps: [{ id: 'download', name: '下载模型', status: 'running', progress: 0.4, completed: null, total: null, startedAt: null, finishedAt: null }],
    error: null,
    progress: 0.4,
    remaining: null,
    target: { type: 'environment', id: 1 },
    belongsTo: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    ...extra,
  }
}

describe('下载状态', () => {
  it('从没下载过：idle，没有任务编号', () => {
    expect(downloadState(undefined, [])).toEqual({ status: 'idle', progress: 0, lines: [], error: null })
  })

  it('排队中和运行中都算 running，进度取这一步的', () => {
    expect(downloadState(task('queued', { steps: [] }), [])).toMatchObject({ status: 'running', progress: 0, taskId: 5 })
    expect(downloadState(task('running'), ['a'])).toMatchObject({ status: 'running', progress: 0.4, lines: ['a'], taskId: 5 })
  })

  it('成功算 done；失败带原因、取消说已取消，都算 failed；日志只留最后 30 行', () => {
    const lines = Array.from({ length: 40 }, (_, index) => String(index))
    expect(downloadState(task('succeeded'), lines)).toMatchObject({ status: 'done', progress: 1, error: null })
    expect(downloadState(task('succeeded'), lines).lines).toHaveLength(30)
    const failed = task('failed', { error: { code: 'model_download_failed', message: '下不下来', details: {} } })
    expect(downloadState(failed, [])).toMatchObject({ status: 'failed', error: '下不下来' })
    expect(downloadState(task('cancelled'), [])).toMatchObject({ status: 'failed', error: '下载已取消' })
  })
})
