// 训练成功后的清理：删掉续训存档、中间权重和配置，留下预处理特征。
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanupTrainingArtifacts } from '../../src/task'

let expDir: string

beforeEach(async () => {
  expDir = await mkdtemp(join(tmpdir(), 'cyrano-training-cleanup-'))
})

afterEach(async () => {
  await rm(expDir, { recursive: true, force: true })
})

describe('cleanupTrainingArtifacts：训练成功后的清理', () => {
  it('删掉续训存档、中间权重、训练配置和产物记录，留下预处理特征和清单', async () => {
    for (const file of [
      '2-name2text.txt',
      '6-name2semantic.tsv',
      'train.list',
      '4-cnhubert/1.pt',
      '5-wav32k/1.wav',
      '7-sv_cn/1.pt',
      'logs_s1_v2ProPlus/G_2.pth',
      'logs_s2_v2ProPlus/G_2.pth',
      'weights/sovits/t1_e2_s14.pth',
      'config_s1.yaml',
      'config_s2.json',
      'outputs.json',
    ]) {
      await mkdir(join(expDir, file, '..'), { recursive: true })
      await writeFile(join(expDir, file), 'x')
    }

    await cleanupTrainingArtifacts(expDir)

    expect((await readdir(expDir)).sort()).toEqual([
      '2-name2text.txt',
      '4-cnhubert',
      '5-wav32k',
      '6-name2semantic.tsv',
      '7-sv_cn',
      'train.list',
    ])
  })

  it('目录里没有这些中间产物也能重复调用', async () => {
    await expect(cleanupTrainingArtifacts(expDir)).resolves.toBeUndefined()
    await expect(cleanupTrainingArtifacts(expDir)).resolves.toBeUndefined()
  })
})
