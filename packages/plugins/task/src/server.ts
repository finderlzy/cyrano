// 任务队列插件的后端：把队列挂成 ctx.task 服务，提供任务接口。
// 三处和别的插件接上：
// 一、别的插件经 ctx.task.define 登记任务类型，登记挂在调用方名下；
// 二、插件被关掉时（plugin/disable），取消它排队或运行中的任务；
// 三、角色插件在时，参与连带删除的检查：被任务占用的角色、参考音频、模型不能删。
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import type { SchemaStep } from '@cyrano/shared'
import {
  ErrorCodes,
  type EnqueueTaskInput,
  type TaskResource,
  type TaskService,
  type TaskTypeDefinition,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import { TaskQueue, taskSchema, type TaskRow } from './queue'
import { registerRoutes } from './routes'

export interface TaskPluginConfig {
  /** 用户数据目录；任务日志放在它下面的 tasks/logs/。 */
  dataDir: string
}

class TaskServiceImpl extends Service implements TaskService {
  constructor(
    ctx: Context,
    private readonly queue: TaskQueue,
  ) {
    super(ctx, 'task')
  }

  // this.ctx 是调用方插件的上下文：登记归调用方，它关闭时自动撤销。
  // 记下调用方是哪个插件，插件被关掉时才知道该取消哪些任务。
  // 登记通常发生在调用方启动途中，宿主那时还没把它记为运行中，所以到发起任务时再认。
  define<P>(definition: TaskTypeDefinition<P>): void {
    const ctx = this.ctx
    const owner = () => ctx.get('pluginHost')?.pluginOf(ctx) ?? null
    ctx.effect(() => this.queue.define(definition, owner), `task.define(${definition.type})`)
  }
  enqueue<P>(input: EnqueueTaskInput<P>) {
    return this.queue.enqueue(input)
  }
  get(id: number) {
    return this.queue.get(id)
  }
  inspect<P = unknown>(id: number) {
    return this.queue.inspect<P>(id)
  }
  cancel(id: number) {
    return this.queue.cancel(id)
  }
  retry(id: number) {
    return this.queue.retry(id)
  }
  dropStep(id: number, step: string) {
    return this.queue.dropStep(id, step)
  }
  latestOf(resource: TaskResource) {
    return this.queue.latestOf(resource)
  }
  log(id: number) {
    return this.queue.log(id)
  }
  usersOf(resource: TaskResource) {
    return this.queue.usersOf(resource)
  }
}

// 表结构升级，只能往后加。
const schemaSteps: SchemaStep[] = [
  // 一：任务加上归属（角色或配音工程）。旧任务说不清归属，两列留空。
  (editor) => {
    if (!editor.tableExists('task_tasks')) return
    if (!editor.hasColumn('task_tasks', 'belongs_type')) editor.exec('ALTER TABLE task_tasks ADD COLUMN belongs_type TEXT')
    if (!editor.hasColumn('task_tasks', 'belongs_id')) editor.exec('ALTER TABLE task_tasks ADD COLUMN belongs_id INTEGER')
  },
  // 二：任务记下的信息（例如配音任务做完了哪几句），JSON 对象。
  (editor) => {
    if (editor.tableExists('task_tasks') && !editor.hasColumn('task_tasks', 'notes')) {
      editor.exec("ALTER TABLE task_tasks ADD COLUMN notes TEXT NOT NULL DEFAULT '{}'")
    }
  },
]

export const plugin = {
  name: 'task',
  inject: ['server', 'database'],
  apply(ctx: Context, config: TaskPluginConfig): void {
    ctx.database.migrate('task', schemaSteps)
    const queue = new TaskQueue({
      table: ctx.database.defineTable<TaskRow>('task_tasks', taskSchema),
      logDir: join(config.dataDir, 'tasks', 'logs'),
      onSettled: (task) => ctx.emit('task/settled', task),
      warn: (message, error) => ctx.logger('task').warn(message, error),
    })
    queue.init()
    // 插件关闭或宿主退出：中止运行中的任务并等它停下，库里的状态留给重启时处理。
    ctx.effect(() => () => queue.close(), 'task.queue')

    // 用户关掉插件时取消它的任务；宿主整体退出时不取消，任务留到重启之后。
    // 宿主退出时先把队列关上，免得随后各插件撤销任务类型时被当成“插件意外停下”。
    ctx.on('plugin/disable', (name, reason) => {
      if (reason === 'disable') queue.cancelOwnedBy(name)
      else void queue.close()
    })

    new TaskServiceImpl(ctx, queue)

    // 角色插件在就参与它的连带删除检查，不在就算了；登记随角色插件或本插件关闭撤销。
    ctx.inject(['character'], (inner) => {
      inner.character.registerDeletion({
        name: 'task',
        check(target) {
          const resource = { type: target.kind, id: target.id }
          const users = queue.usersOf(resource)
          if (!users.length) return
          throw AppError.conflict('正被任务使用，等任务结束或取消后再删除', ErrorCodes.resourceInUse, {
            resource,
            tasks: users.map((task) => task.id),
          })
        },
      })
    })

    registerRoutes(ctx, queue)
  },
}
