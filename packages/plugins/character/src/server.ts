// 角色插件的后端：数据表、对外的服务、接口。
// 服务（ctx.character）给数据集和各引擎用：查角色、登记连带删除的参与者、
// 按同一套流程执行删除。登记挂在调用方名下，调用方关闭时自动撤销。
// 角色建好后发出事件，数据集插件据此给它建一份数据集。
import { Service, type Context } from 'cordis'
import type { CharacterService, DeletionParticipant, DeletionTarget, StagedDeletion } from '@cyrano/shared'
import { deleteWithParticipants } from './deletion'
import { registerRoutes } from './routes'
import { CharacterStore, characterSchema, type CharacterRow } from './store'

class CharacterServiceImpl extends Service implements CharacterService {
  constructor(
    ctx: Context,
    private readonly store: CharacterStore,
    private readonly participants: DeletionParticipant[],
  ) {
    super(ctx, 'character')
  }

  listCharacters() {
    return this.store.list()
  }
  getCharacter(id: number) {
    return this.store.find(id)
  }

  // 登记挂在调用方名下：调用方关闭时，这里自动撤销。
  registerDeletion(participant: DeletionParticipant): void {
    this.ctx.effect(() => {
      this.participants.push(participant)
      return () => {
        const index = this.participants.indexOf(participant)
        if (index >= 0) this.participants.splice(index, 1)
      }
    }, `character.deletion(${participant.name})`)
  }

  runDeletion(target: DeletionTarget, own: () => Promise<StagedDeletion>): Promise<void> {
    return deleteWithParticipants({
      target,
      participants: this.participants,
      own,
      log: (message, error) => this.ctx.logger('character').warn(message, error),
    })
  }
}

export const plugin = {
  name: 'character',
  inject: ['server', 'database', 'requestGate'],
  apply(ctx: Context): void {
    const participants: DeletionParticipant[] = []
    // 表名带插件名前缀：所有插件共用一个数据库文件，不加前缀容易撞名。
    const store = new CharacterStore(ctx.database.defineTable<CharacterRow>('character_characters', characterSchema))

    // 角色本身的新建、修改、删除只写数据库，环境没就绪也允许。
    ctx.requestGate.exempt(
      ({ method, path }) =>
        (method === 'POST' && path === '/api/characters') ||
        (['PATCH', 'DELETE'].includes(method) && /^\/api\/characters\/[^/]+$/.test(path)),
    )
    const service = new CharacterServiceImpl(ctx, store, participants)
    registerRoutes(ctx, {
      store,
      runDeletion: (target, own) => service.runDeletion(target, own),
      created: (character) => ctx.parallel('character/created', character),
    })
  },
}
