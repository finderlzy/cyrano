// 任务出错和剩余时间怎么对用户说，按 docs/ui.md 第 5 节：
// 错误先说发生了什么、再说怎么办，不贴异常原文；常见的原因写成人话，认不出的写“出了未知错误”；
// 剩余时间按已用时间和完成比例线性估算，进度不足 5% 或刚开始时不给。
import { describe, expect, it } from 'vitest'
import type { Task, TaskStep } from '@cyrano/shared'
import {
  explainTaskError,
  explainText,
  formatRemaining,
  shouldFollowLog,
  taskRemainingSeconds,
} from '@cyrano/client-util'

function step(id: string, name: string, status: TaskStep['status'], progress: number | null = null): TaskStep {
  return { id, name, status, progress, completed: null, total: null }
}

function failed(error: Partial<NonNullable<Task['error']>>, stepName = '训练'): Task {
  return {
    id: 1,
    type: 'training',
    status: 'failed',
    position: null,
    steps: [step('a', '特征提取', 'done', 1), step('b', stepName, 'failed')],
    error: { code: 'task_failed', message: '任务出错：x', details: {}, ...error },
    target: { type: 'training', id: 1 },
    belongsTo: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:01.000Z',
    finishedAt: '2026-01-01T00:00:09.000Z',
  }
}

describe('explainTaskError：常见错误写成人话和下一步', () => {
  it('没有错误时没有说明', () => {
    expect(explainTaskError({ ...failed({}), error: null })).toBeNull()
  })

  it('显存不够：从脚本输出里认出来，不贴原文', () => {
    const task = failed({
      code: 'gsv_script_failed',
      message: 'GSV 环境里的脚本运行失败：s2_train.py',
      details: { stderr: 'torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB' },
    })
    const explained = explainTaskError(task)!
    expect(explained.what).toBe('训练出错：显卡显存不够')
    expect(explained.next).toContain('关掉其他占用显卡的程序')
    expect(explained.known).toBe(true)
    expect(explained.what + explained.next).not.toContain('OutOfMemoryError')
  })

  it('磁盘满', () => {
    const explained = explainTaskError(
      failed({ code: 'command_failed', message: 'ffmpeg 处理失败', details: { stderr: 'av_interleaved_write_frame(): No space left on device' } }, '合成'),
    )!
    expect(explained.what).toBe('合成出错：磁盘空间满了')
    expect(explained.next).toContain('清理磁盘')
  })

  it('计算端连不上', () => {
    const explained = explainTaskError(failed({ message: '任务出错：connect ECONNREFUSED 127.0.0.1:3300' }))!
    expect(explained.what).toBe('训练出错：连不上计算端')
    expect(explained.next).toContain('计算容器')
    const slow = explainTaskError(failed({ message: '任务出错：计算容器 30 秒没有响应' }))!
    expect(slow.what).toBe('训练出错：连不上计算端')
  })

  it('模型下载失败：说的是模型没下来、检查网络，不说成连不上计算端', () => {
    const explained = explainTaskError(
      failed({
        code: 'model_download_failed',
        message: '模型没能下载：gsv/pretrained/v2Pro/s2Gv2Pro.pth：所有来源都失败（ModelScope：fetch failed；hf-mirror：fetch failed）',
      }),
    )!
    expect(explained.what).toBe('训练出错：模型没能下载下来')
    expect(explained.next).toContain('网络')
    expect(explained.what).not.toContain('计算端')
    expect(explained.known).toBe(true)
  })

  it('文件格式不对', () => {
    const explained = explainTaskError(
      failed(
        { code: 'command_failed', message: 'ffmpeg 处理失败', details: { stderr: 'x.mp4: Invalid data found when processing input' } },
        '合成成片',
      ),
    )!
    expect(explained.what).toBe('合成成片出错：文件格式不对或已损坏')
    expect(explained.next).toContain('换一个文件')
  })

  it('素材太短', () => {
    const explained = explainTaskError(
      failed({ code: 'preprocess_failed', message: '清洗结束了，但没有得到任何切片' }, '切片'),
    )!
    expect(explained.what).toBe('切片出错：素材太短，没有切出可用的片段')
    expect(explained.next).toContain('更长')
  })

  it('模型权重文件坏了', () => {
    const explained = explainTaskError(
      failed({ code: 'invalid_weights', message: '权重文件无法识别', details: { reason: 'PytorchStreamReader failed reading zip archive' } }, '逐句合成'),
    )!
    expect(explained.what).toBe('逐句合成出错：模型文件损坏或不完整')
    expect(explained.next).toContain('重新训练')
  })

  it('被中断', () => {
    const explained = explainTaskError(failed({ code: 'interrupted', message: '后端重启，任务被中断' }))!
    expect(explained.what).toContain('中断')
    expect(explained.next).toContain('重试')
  })

  it('业务错误本来就是人话，原样说，下一步按提示改正', () => {
    const explained = explainTaskError(failed({ code: 'dubbing_nothing_to_synthesize', message: '没有需要合成的句子' }))!
    expect(explained.what).toBe('没有需要合成的句子')
    expect(explained.known).toBe(true)
    expect(explained.next).toContain('重试')
  })

  it('认不出的错误：出了未知错误，给看日志和重试，不贴异常原文', () => {
    const explained = explainTaskError(failed({ message: "任务出错：KeyError: 'weights'" }))!
    expect(explained.what).toBe('训练出了未知错误')
    expect(explained.known).toBe(false)
    expect(explained.next).toContain('看日志')
    expect(explained.next).toContain('重试')
    expect(explained.what + explained.next).not.toContain('KeyError')
  })

  it('脚本运行失败但认不出原因，也是未知错误', () => {
    const explained = explainTaskError(
      failed({ code: 'gsv_script_failed', message: 'GSV 环境里的脚本运行失败：s1_train.py', details: { stderr: 'Segmentation fault' } }),
    )!
    expect(explained.what).toBe('训练出了未知错误')
  })

  it('清洗：认不出原因，写明哪一步、哪个文件出了未知错误，不贴原文，给看日志和重试', () => {
    const explained = explainTaskError({
      ...failed({
        code: 'preprocess_failed',
        message: '去混响在“clip_017.wav”出错：cannot process clip_017.wav',
        details: { step: 'dereverb', file: 'clip_017.wav' },
      }),
      type: 'preprocess',
    })!
    expect(explained.what).toBe('去混响在“clip_017.wav”出了未知错误')
    expect(explained.what).not.toContain('cannot process')
    expect(explained.known).toBe(false)
    expect(explained.next).toContain('看日志')
    expect(explained.next).toContain('重试')
  })

  it('清洗：原因认得出就换成人话', () => {
    const explained = explainTaskError({
      ...failed({
        code: 'preprocess_failed',
        message: '去混响在“clip_017.wav”出错：RuntimeError: CUDA out of memory',
        details: { step: 'dereverb', file: 'clip_017.wav', stderr: 'RuntimeError: CUDA out of memory' },
      }),
      type: 'preprocess',
    })!
    expect(explained.what).toBe('去混响在“clip_017.wav”出错：显卡显存不够')
  })

  it('清洗：脚本查明输入全是静音，说素材没有声音，不贴异常原文', () => {
    const message = '去混响在“静音.wav”出错：RuntimeError: 素材全是静音：静音.wav'
    const explained = explainTaskError({
      ...failed({ code: 'preprocess_failed', message, details: { step: 'dereverb', file: '静音.wav' } }),
      type: 'preprocess',
    })!
    expect(explained.what).toBe('去混响在“静音.wav”出错：素材里没有可用的声音（全是静音，或声音数据无效）')
    expect(explained.next).toContain('换成有声音的')
    expect(explained.known).toBe(true)
  })

  it('清洗：计算算出无效数值，说是计算出错，不说素材没有声音，也不让人删素材', () => {
    const messages = [
      '去混响在“a.wav”出错：RuntimeError: 去混响算出了无效数值（NaN），不是素材没有声音：a.wav',
      // 旧脚本或其他路径漏出来的库里原始异常，也不能当成素材没声音。
      '去混响在“a.wav”出错：librosa.util.exceptions.ParameterError: Audio buffer is not finite everywhere',
    ]
    for (const message of messages) {
      const explained = explainTaskError({
        ...failed({ code: 'preprocess_failed', message, details: { step: 'dereverb', file: 'a.wav' } }),
        type: 'preprocess',
      })!
      expect(explained.what).toBe('去混响在“a.wav”出错：计算算出了无效数值（不是素材没有声音）')
      expect(explained.what).not.toContain('没有可用的声音')
      expect(explained.next).not.toContain('删掉')
      expect(explained.known).toBe(true)
    }
  })
})

describe('文件找不到', () => {
  it('导出：源文件被删了，ffmpeg 的输出里有“Error opening input”，不能被认成格式不对', () => {
    const explained = explainTaskError(
      failed({
        code: 'command_failed',
        message: 'ffmpeg 处理失败',
        details: {
          stderr: 'Error opening input file /data/dubbings/2/material.mp4.\nError opening input files: No such file or directory',
        },
      }),
    )!
    expect(explained.what).toContain('要用的文件找不到了（可能被删除或移走了）')
    expect(explained.next).toContain('放回')
    expect(explained.next).toContain('重新导入')
    expect(explained.known).toBe(true)
  })

  it('认得出 ENOENT', () => {
    expect(explainText("ENOENT: no such file or directory, open '/x.wav'").what).toBe('要用的文件找不到了（可能被删除或移走了）')
  })
})

describe('explainText：只有一段文字的错误（例如某一句合成失败）', () => {
  it('认得出的换成人话，认不出的写未知错误', () => {
    expect(explainText('RuntimeError: CUDA out of memory').what).toBe('显卡显存不够')
    expect(explainText('tts failed').what).toBe('出了未知错误')
    expect(explainText('tts failed').next).toContain('看日志')
  })

  it('全是中文的是写给人看的，原样说；夹着英文异常的不贴原文', () => {
    const human = explainText('还没有选择参考音频')
    expect(human.what).toBe('还没有选择参考音频')
    expect(human.known).toBe(true)
    const mixed = explainText('GSV 推理服务返回了错误：tts failed，fake failure')
    expect(mixed.what).toBe('出了未知错误')
    expect(mixed.what + mixed.next).not.toContain('tts failed')
  })

  it('推理服务回的原因里有显存不够，认得出', () => {
    expect(explainText('GSV 推理服务返回了错误：tts failed，CUDA out of memory').what).toBe('显卡显存不够')
  })
})

describe('剩余时间', () => {
  const start = Date.parse('2026-01-01T00:00:00.000Z')
  function running(percent: number, startedAgoSec: number): { task: Task; now: number } {
    const task: Task = {
      ...failed({}),
      status: 'running',
      error: null,
      steps: [step('a', '合成', 'running', percent)],
      startedAt: new Date(start).toISOString(),
      finishedAt: null,
    }
    return { task, now: start + startedAgoSec * 1000 }
  }

  it('按已用时间和完成比例线性估算', () => {
    const { task, now } = running(0.25, 60)
    expect(taskRemainingSeconds(task, now)).toBe(180)
    const half = running(0.5, 100)
    expect(taskRemainingSeconds(half.task, half.now)).toBe(100)
  })

  it('进度不足 5%、刚开始、没在运行时不给', () => {
    const low = running(0.04, 100)
    expect(taskRemainingSeconds(low.task, low.now)).toBeNull()
    const fresh = running(0.5, 1)
    expect(taskRemainingSeconds(fresh.task, fresh.now)).toBeNull()
    const queued = running(0.5, 100)
    expect(taskRemainingSeconds({ ...queued.task, status: 'queued', startedAt: null }, queued.now)).toBeNull()
    expect(taskRemainingSeconds({ ...queued.task, status: 'failed' }, queued.now)).toBeNull()
  })

  it('已经做完的步骤也算进比例，没有开始时间不给', () => {
    const { task, now } = running(0.5, 100)
    const two: Task = { ...task, steps: [step('a', '前', 'done', 1), step('b', '后', 'running', 0.5)] }
    // 整体 75%，用了 100 秒，还剩约 33 秒。
    expect(taskRemainingSeconds(two, now)).toBe(33)
    expect(taskRemainingSeconds({ ...two, startedAt: null }, now)).toBeNull()
  })

  it('写成“约剩”几秒、几分钟、几小时', () => {
    expect(formatRemaining(12)).toBe('约剩 15 秒')
    expect(formatRemaining(59)).toBe('约剩 1 分钟')
    expect(formatRemaining(240)).toBe('约剩 4 分钟')
    expect(formatRemaining(241)).toBe('约剩 5 分钟')
    expect(formatRemaining(3600)).toBe('约剩 1 小时')
    expect(formatRemaining(5400)).toBe('约剩 1 小时 30 分钟')
  })
})

describe('日志滚动', () => {
  it('停在底部附近就跟着滚，用户往上翻了就不动', () => {
    expect(shouldFollowLog({ scrollTop: 400, clientHeight: 200, scrollHeight: 600 })).toBe(true)
    expect(shouldFollowLog({ scrollTop: 390, clientHeight: 200, scrollHeight: 600 })).toBe(true)
    expect(shouldFollowLog({ scrollTop: 100, clientHeight: 200, scrollHeight: 600 })).toBe(false)
    // 内容还不够一屏，没有可翻的。
    expect(shouldFollowLog({ scrollTop: 0, clientHeight: 200, scrollHeight: 150 })).toBe(true)
  })
})
