import { describe, expect, it } from 'vitest'
import type { DeletionParticipant, DeletionTarget, StagedDeletion } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import { deleteWithParticipants } from '../../src/deletion'

const character: DeletionTarget = { kind: 'character', id: 1, characterId: 1 }

// 记录每个动作发生的先后，用来断言“要么全成、要么不动”。
function setup() {
  const events: string[] = []
  const staged = (name: string): StagedDeletion => ({
    commit: () => void events.push(`${name}:commit`),
    rollback: () => void events.push(`${name}:rollback`),
  })
  const participant = (
    name: string,
    options: { check?: 'fail'; stage?: 'fail'; rollback?: 'fail'; commit?: 'fail' } = {},
  ): DeletionParticipant => ({
    name,
    check() {
      events.push(`${name}:check`)
      if (options.check === 'fail') throw AppError.conflict(`${name} 占用`, 'in_use')
    },
    async stage() {
      events.push(`${name}:stage`)
      if (options.stage === 'fail') throw new Error(`${name} 暂存失败`)
      return {
        commit() {
          events.push(`${name}:commit`)
          if (options.commit === 'fail') throw new Error('确认失败')
        },
        rollback() {
          events.push(`${name}:rollback`)
          if (options.rollback === 'fail') throw new Error('撤回失败')
        },
      }
    },
  })
  const own = (fail = false) => async () => {
    events.push('own:stage')
    if (fail) throw new Error('自己的数据删不掉')
    return staged('own')
  }
  const problems: string[] = []
  const log = (message: string) => void problems.push(message)
  return { events, participant, own, log, problems }
}

describe('连带删除', () => {
  it('先全部检查，再依次暂存，最后统一确认', async () => {
    const { events, participant, own, log } = setup()
    await deleteWithParticipants({
      target: character,
      participants: [participant('dataset'), participant('inference')],
      own: own(),
      log,
    })
    expect(events).toEqual([
      'dataset:check',
      'inference:check',
      'dataset:stage',
      'inference:stage',
      'own:stage',
      'dataset:commit',
      'inference:commit',
      'own:commit',
    ])
  })

  it('任何一个检查不通过：什么都没动，错误原样抛出', async () => {
    const { events, participant, own, log } = setup()
    const error = await deleteWithParticipants({
      target: character,
      participants: [participant('dataset'), participant('task', { check: 'fail' }), participant('inference')],
      own: own(),
      log,
    }).catch((reason) => reason)
    expect(error).toBeInstanceOf(AppError)
    expect(error.status).toBe(409)
    expect(events).toEqual(['dataset:check', 'task:check'])
  })

  it('某个参与者暂存失败：已暂存的按相反顺序撤回，自己的数据没动', async () => {
    const { events, participant, own, log } = setup()
    await expect(
      deleteWithParticipants({
        target: character,
        participants: [participant('a'), participant('b'), participant('c', { stage: 'fail' }), participant('d')],
        own: own(),
        log,
      }),
    ).rejects.toThrowError('c 暂存失败')
    expect(events.filter((event) => !event.endsWith(':check'))).toEqual([
      'a:stage',
      'b:stage',
      'c:stage',
      'b:rollback',
      'a:rollback',
    ])
  })

  it('角色自己的数据删不掉：所有参与者撤回', async () => {
    const { events, participant, own, log } = setup()
    await expect(
      deleteWithParticipants({
        target: character,
        participants: [participant('a'), participant('b')],
        own: own(true),
        log,
      }),
    ).rejects.toThrowError('自己的数据删不掉')
    expect(events.filter((event) => !event.endsWith(':check'))).toEqual([
      'a:stage',
      'b:stage',
      'own:stage',
      'b:rollback',
      'a:rollback',
    ])
  })

  it('撤回本身失败：记下来，继续撤回其余的，抛出的还是最初的错误', async () => {
    const { events, participant, own, log, problems } = setup()
    await expect(
      deleteWithParticipants({
        target: character,
        participants: [participant('a'), participant('b', { rollback: 'fail' })],
        own: own(true),
        log,
      }),
    ).rejects.toThrowError('自己的数据删不掉')
    expect(events).toContain('a:rollback')
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('b')
  })

  it('确认阶段出错只记录，不影响结果，其余参与者照常确认', async () => {
    const { events, participant, own, log, problems } = setup()
    await deleteWithParticipants({
      target: character,
      participants: [participant('a', { commit: 'fail' }), participant('b')],
      own: own(),
      log,
    })
    expect(events.slice(-3)).toEqual(['a:commit', 'b:commit', 'own:commit'])
    expect(problems).toHaveLength(1)
  })

  it('删除参考音频或模型：只做检查，不暂存参与者', async () => {
    for (const kind of ['reference', 'model'] as const) {
      const { events, participant, own, log } = setup()
      await deleteWithParticipants({
        target: { kind, id: 5, characterId: 1 },
        participants: [participant('dataset'), participant('task')],
        own: own(),
        log,
      })
      expect(events).toEqual(['dataset:check', 'task:check', 'own:stage', 'own:commit'])
    }
  })

  it('删除参考音频时检查不通过：自己的数据也不动', async () => {
    const { events, participant, own, log } = setup()
    await expect(
      deleteWithParticipants({
        target: { kind: 'reference', id: 5, characterId: 1 },
        participants: [participant('task', { check: 'fail' })],
        own: own(),
        log,
      }),
    ).rejects.toBeInstanceOf(AppError)
    expect(events).toEqual(['task:check'])
  })

  it('参与者可以只检查或只暂存', async () => {
    const { events, own, log } = setup()
    await deleteWithParticipants({
      target: character,
      participants: [{ name: 'empty' }, { name: 'check-only', check: () => void events.push('check-only') }],
      own: own(),
      log,
    })
    expect(events).toEqual(['check-only', 'own:stage', 'own:commit'])
  })
})
