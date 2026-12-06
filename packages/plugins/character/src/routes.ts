// 角色插件的接口，对应 docs/api.md 第 4 节。
// 这里只管请求的解析和校验、响应的形状；业务逻辑在 CharacterStore。
import type { Context } from 'cordis'
import { ErrorCodes, type Character, type DeletionTarget, type Language, type StagedDeletion } from '@cyrano/shared'
import { AppError, json, noContent, readJsonObject } from '@cyrano/server-util'
import { CharacterStore, invalidLanguage, isLanguage } from './store'

type Fields = Record<string, unknown>

// 编号不合法和资源不存在，对调用方是一回事，都按 404。
function characterId(req: { params: unknown }): number {
  const raw = (req.params as { id: string }).id
  const id = /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
  return id
}

// 可选的字符串字段：没写返回 undefined，写了但不是字符串返回 400。
function optionalString(body: Fields, field: string): string | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw AppError.badRequest(`${field} 必须是字符串`)
  return value
}

function requiredName(body: Fields): string {
  const name = body.name
  if (typeof name !== 'string' || !name.trim()) throw AppError.badRequest('name 不能为空')
  return name.trim()
}

// 语言：没写返回 undefined，不是字符串 400，不认识 422。
function optionalLanguage(body: Fields): Language | undefined {
  const value = optionalString(body, 'language')
  if (value === undefined) return undefined
  if (!isLanguage(value)) throw invalidLanguage()
  return value
}

export interface RouteDeps {
  store: CharacterStore
  runDeletion(target: DeletionTarget, own: () => Promise<StagedDeletion>): Promise<void>
  /** 角色建好后通知各监听方（数据集插件据此建数据集）。 */
  created(character: Character): Promise<unknown>
}

export function registerRoutes(ctx: Context, { store, runDeletion, created }: RouteDeps): void {
  const server = ctx.server

  server.get('/api/characters', async (_req, res) => {
    json(res, 200, store.list())
  })

  server.post('/api/characters', async (req, res) => {
    const body = await readJsonObject(req)
    const name = requiredName(body)
    if (body.language === undefined || body.language === null) throw AppError.badRequest('language 不能为空')
    const language = optionalLanguage(body)!
    const note = optionalString(body, 'note') ?? ''
    const character = store.create({ name, language, note })
    await created(character)
    json(res, 201, character)
  })

  server.get('/api/characters/:id', async (req, res) => {
    json(res, 200, store.require(characterId(req)))
  })

  server.patch('/api/characters/:id', async (req, res) => {
    const id = characterId(req)
    store.require(id)
    const body = await readJsonObject(req)
    const patch: { name?: string; language?: Language; note?: string } = {}
    if (body.name !== undefined) patch.name = requiredName(body)
    patch.language = optionalLanguage(body)
    patch.note = optionalString(body, 'note')
    json(res, 200, store.update(id, patch))
  })

  server.delete('/api/characters/:id', async (req, res) => {
    const id = characterId(req)
    store.require(id)
    await runDeletion({ kind: 'character', id, characterId: id }, async () => store.stage(id))
    noContent(res)
  })
}
