// RVC 和 GSV 共用一张显卡：RVC 训练独占显卡时，GSV 推理服务要让出来，训练期间也起不来。
// 以前 RVC 训练不管 GSV，推理服务还占着显存就开训，会爆显存。
// 计算容器程序是真的，GSV、RVC 的脚本是替身；两边共用同一个计算端客户端，也就共用同一份资源租约。
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ComputeClient } from '../../../compute/src/client'
import { GsvManager } from '../../../gsv/src/manager'
import { installFakeGsv, startFakeCompute, waitNoProcessesUnder, writeFakeModel, type FakeCompute } from '../../../gsv/src/testing'
import { RvcManager } from '../../src/service'
import { installFakeRvc } from '../../src/testing'

let root: string
let compute: FakeCompute
let client: ComputeClient
let gsv: GsvManager
let rvc: RvcManager

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-rvc-gpu-'))
  installFakeGsv(root)
  installFakeRvc(root)
  compute = await startFakeCompute(root, { gpu: true })
  client = new ComputeClient({ url: compute.url })
  await client.refresh()
  gsv = new GsvManager({ compute: () => client as never, idleMs: 60_000, startTimeoutMs: 5000 })
  rvc = new RvcManager({ compute: () => client as never })
})

afterEach(async () => {
  await gsv.dispose()
  client.resources.dispose()
  await compute.close()
  await waitNoProcessesUnder(root).finally(() => rm(root, { recursive: true, force: true }))
})

function training(epochs: number) {
  mkdirSync(join(root, 'slices'), { recursive: true })
  const audio = join(root, 'slices', '1.wav')
  writeFileSync(audio, 'RIFFfake')
  return { entries: [{ audio }], outputDir: join(root, 'out'), params: { epochs, batchSize: 1, pitchMethod: 'rmvpe' as const } }
}

const holders = () => client.resources.list().map((lease) => `${lease.holder.label}:${lease.gpu ?? '-'}`)

describe('RVC 训练独占显卡', () => {
  it('GSV 推理服务开着就先让它停下，训练完显卡上没有残留的登记', async () => {
    await gsv.start(writeFakeModel(join(root, 'models'), 'start'))
    expect(gsv.status().status).toBe('running')
    expect(holders()).toEqual(['GSV 推理服务:shared'])

    const result = await rvc.train(training(2))
    expect(result.weights).toMatch(/\.pth$/)
    expect(gsv.status().status).toBe('stopped')
    expect(holders()).toEqual([])
  })

  it('训练期间要起 GSV 推理服务，直接报 409 gpu_busy，不排队；训练完再起就行', async () => {
    const running = rvc.train(training(60))
    for (let tries = 0; !holders().includes('RVC 训练:exclusive'); tries++) {
      if (tries > 200) throw new Error('训练一直没占上显卡')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const model = writeFakeModel(join(root, 'models'), 'start')
    await expect(gsv.start(model)).rejects.toMatchObject({ status: 409, code: 'gpu_busy' })
    await running
    await gsv.start(model)
    expect(gsv.status().status).toBe('running')
  })
})
