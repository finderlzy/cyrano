// 新建配音：先问“手里有什么”（四种材料），再选用哪个角色；名字可以留空，拿文件名补。
// 选角色时显示它已有的出声方式（和角色列表里的小状态是同一份）；材料不同，要的文件不同。
// 视频里有自己念的台词、一段音频：建好后马上开始识别。
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Character, DubbingDetail, DubbingMaterial, DubbingMaterialInfo, Language, LineSourceInfo } from '@cyrano/shared'
import { apiGet, apiRequest, useSlotItems, type CharacterSlots } from '@cyrano/client-util'
import { Icon, type IconName } from './icons'
import { defaultProjectTitle } from './page-view'
import { messageOf, navigateTo } from './view'

const materialIcons: Record<DubbingMaterial, IconName> = {
  'video-voice': 'video',
  'video-subtitle': 'subtitle',
  audio: 'audio',
  script: 'script',
}

/** 选中的角色已有的出声方式：各插件报告的小状态原样显示，一个都没有就提示先去角色页。 */
function CharacterVoices({ character, slots }: { character: Character; slots: CharacterSlots }) {
  const items = useSlotItems(slots, 'status')
  const [parts, setParts] = useState<Record<string, ReactNode | null>>({})
  const reporters = useRef(new Map<string, (part: ReactNode | null) => void>())
  const reporterFor = (id: string) => {
    let reporter = reporters.current.get(id)
    if (!reporter) {
      reporter = (part) => setParts((old) => (old[id] === part ? old : { ...old, [id]: part }))
      reporters.current.set(id, reporter)
    }
    return reporter
  }
  const shown = items.filter((item) => parts[item.id])
  const reported = items.every((item) => parts[item.id] !== undefined)
  return (
    <div className="row-wrap small" data-testid="dubbing-character-voices">
      {items.map((item) => (
        <item.component key={item.id} character={character} revision={0} report={reporterFor(item.id)} />
      ))}
      <span className="muted">这个角色能：</span>
      {shown.map((item) => (
        <span key={item.id}>{parts[item.id]}</span>
      ))}
      {reported && !shown.length ? (
        <span className="row-wrap" data-testid="dubbing-character-no-model">
          <span className="muted">还没有模型，先到角色页训练或导入</span>
          <button type="button" className="button dub-small" data-testid="dubbing-create-go-train" onClick={() => navigateTo(`/characters?id=${character.id}`)}>
            去训练
          </button>
        </span>
      ) : null}
    </div>
  )
}

export function CreateDialog({
  characters,
  slots,
  onClose,
  onCreated,
}: {
  characters: Character[]
  slots: CharacterSlots
  onClose(): void
  onCreated(project: DubbingDetail, taskId: number | null): void
}) {
  const [materials, setMaterials] = useState<DubbingMaterialInfo[]>([])
  const [extensions, setExtensions] = useState<string[]>(['.srt'])
  const [material, setMaterial] = useState<DubbingMaterial | null>(null)
  const [title, setTitle] = useState('')
  const [characterId, setCharacterId] = useState<number | null>(characters[0]?.id ?? null)
  const [file, setFile] = useState<File | null>(null)
  const [subtitle, setSubtitle] = useState<File | null>(null)
  const [text, setText] = useState('')
  const [textFile, setTextFile] = useState<File | null>(null)
  const [language, setLanguage] = useState<Language | ''>('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    apiGet<LineSourceInfo[]>('/api/dubbings/line-sources')
      .then((sources) => {
        if (!alive) return
        const exts = sources.filter((source) => source.input === 'file').flatMap((source) => source.extensions)
        if (exts.length) setExtensions(exts)
      })
      .catch((reason) => alive && setError(messageOf(reason)))
    return () => {
      alive = false
    }
  }, [])

  // 材料能不能用看这个角色有没有出声的东西：换角色时重读，现在选的那种用不了就换成第一种能用的。
  useEffect(() => {
    let alive = true
    const query = characterId === null ? '' : `?characterId=${characterId}`
    apiGet<DubbingMaterialInfo[]>(`/api/dubbings/materials${query}`)
      .then((list) => {
        if (!alive) return
        setMaterials(list)
        setMaterial((current) => (current && list.some((item) => item.material === current && item.available) ? current : (list.find((item) => item.available)?.material ?? null)))
      })
      .catch((reason) => alive && setError(messageOf(reason)))
    return () => {
      alive = false
    }
  }, [characterId])

  const character = characters.find((item) => item.id === characterId) ?? null
  const info = materials.find((item) => item.material === material)
  const isVoice = info?.defaultVoice === 'convert'
  // 名字可以留空：提交时用文件名或文稿第一行补上。后端仍然要求标题非空，界面这里补。
  const ready =
    characterId !== null &&
    !!info?.available &&
    (material === 'script' ? !!text.trim() || !!textFile : !!file && (material !== 'video-subtitle' || !!subtitle))
  const titleFromMaterial = defaultProjectTitle({
    fileName: material === 'script' ? textFile?.name : file?.name,
    text: material === 'script' ? text : null,
  })

  const submit = async () => {
    if (!ready || !material || characterId === null) return
    setBusy(true)
    setError(null)
    try {
      const form = new FormData()
      form.append('title', title.trim() || titleFromMaterial)
      form.append('characterId', String(characterId))
      form.append('material', material)
      if (material === 'script') {
        if (text.trim()) form.append('text', text)
        else if (textFile) form.append('file', textFile)
      } else {
        form.append('file', file!)
        if (material === 'video-subtitle') form.append('subtitle', subtitle!)
      }
      // 台词语言对任何材料都适用：中文字幕配日语角色时要明确说按中文念。
      if (language) form.append('language', language)
      const project = await apiRequest<DubbingDetail>('/api/dubbings', { method: 'POST', body: form })
      // 台词要靠识别得到的，建好就开始识别；识别发起不了不算建失败，工程里能看到原因和重试。
      let taskId: number | null = null
      if (isVoice) {
        try {
          taskId = (await apiRequest<{ taskId: number }>(`/api/dubbings/${project.id}/recognize`, { method: 'POST', body: JSON.stringify({}) })).taskId
        } catch {
          taskId = null
        }
      }
      onCreated(project, taskId)
    } catch (reason) {
      setError(messageOf(reason))
      setBusy(false)
    }
  }

  const fileLabel = material === 'audio' ? '音频文件' : '视频文件'
  const fileAccept = material === 'audio' ? 'audio/*' : 'video/*'

  return (
    <div className="modal-backdrop" data-testid="dubbing-create-dialog">
      <div className="modal dub-create">
        <h2>新建配音</h2>
        <div className="dub-ask">你手里有什么？</div>
        <div className="dub-mats">
          {materials.map((item) => (
            <button
              key={item.material}
              type="button"
              className={`dub-mat${item.material === material ? ' dub-mat-on' : ''}`}
              disabled={!item.available}
              aria-pressed={item.material === material}
              title={item.unavailableReason ?? undefined}
              data-testid={`material-${item.material}`}
              onClick={() => setMaterial(item.material)}
            >
              <span className="dub-mat-icon">
                <Icon name={materialIcons[item.material]} size={18} />
              </span>
              <span>
                <span className="dub-mat-title">{item.title}</span>
                <span className="dub-mat-desc">{item.available ? item.description : (item.unavailableReason ?? '现在不能用')}</span>
              </span>
              {item.material === material ? <Icon name="check" size={16} /> : null}
            </button>
          ))}
        </div>

        <div className="dub-form">
          <label className="field">
            用哪个角色
            <select
              className="input select"
              value={characterId ?? ''}
              data-testid="dubbing-new-character"
              onChange={(event) => setCharacterId(event.target.value ? Number(event.target.value) : null)}
            >
              {characters.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            名字（可以不填）
            <input className="input" value={title} placeholder="留空就用文件名" data-testid="dubbing-new-title" onChange={(event) => setTitle(event.target.value)} />
          </label>
          {material === 'script' ? (
            <>
              <label className="field dub-wide">
                文稿（按句拆开，句末标点和换行都断句）
                <textarea className="input" rows={5} value={text} data-testid="dubbing-new-text" onChange={(event) => setText(event.target.value)} />
              </label>
              <label className="field">
                或者上传 .txt
                <input className="input" type="file" accept=".txt,text/plain" data-testid="dubbing-new-textfile" onChange={(event) => setTextFile(event.target.files?.[0] ?? null)} />
              </label>
            </>
          ) : (
            <>
              <label className="field">
                {fileLabel}
                <input className="input" type="file" accept={fileAccept} data-testid="dubbing-new-file" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
              </label>
              {material === 'video-subtitle' ? (
                <label className="field">
                  字幕文件
                  <input className="input" type="file" accept={extensions.join(',')} data-testid="dubbing-new-subtitle" onChange={(event) => setSubtitle(event.target.files?.[0] ?? null)} />
                </label>
              ) : null}
            </>
          )}
          <label className="field">
            台词的语言
            <select className="input select" value={language} data-testid="dubbing-new-language" onChange={(event) => setLanguage(event.target.value as Language | '')}>
              <option value="">跟角色的素材语言{character ? `（${character.language === 'zh' ? '中文' : '日语'}）` : ''}</option>
              <option value="zh">中文</option>
              <option value="ja">日语</option>
            </select>
            <span className="muted small">识别台词和配音都按这个语言：中文字幕配日语角色时选中文。</span>
          </label>
        </div>
        {character ? <CharacterVoices key={character.id} character={character} slots={slots} /> : <p className="muted small">还没有角色，先到“角色”页新建一个。</p>}
        {info ? (
          <p className="muted small dub-hint">
            {isVoice ? '台词靠识别得到，声音默认用你的录音变声；进去后可以逐句改。' : material === 'script' ? '文稿按句拆开，声音默认 TTS，一句接一句排好。' : '字幕当台词，声音默认 TTS；进去后可以逐句改。'}
          </p>
        ) : null}
        {error ? (
          <div className="notice notice-error" data-testid="dubbing-create-error">
            {error}
          </div>
        ) : null}
        <div className="modal-actions">
          <button type="button" className="button" data-testid="dubbing-create-cancel" onClick={onClose}>
            取消
          </button>
          <button type="button" className="button button-primary" disabled={busy || !ready} data-testid="dubbing-create" onClick={() => void submit()}>
            {isVoice ? '创建并开始识别' : '创建'}
          </button>
        </div>
      </div>
    </div>
  )
}
