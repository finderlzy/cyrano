// 任务队列插件的前端入口：提供就地显示任务进度的组件，并在顶栏右侧放任务入口。
// 没有单独的任务页；两项登记都挂在本插件名下，插件关掉，进度组件和顶栏入口随之消失。
import type { Context } from 'cordis'
import { taskProgressSlot } from '@cyrano/client-util'
import { manifest } from '../manifest'
import { TaskCard } from './TaskCard'
import { TaskIndicator } from './TaskIndicator'

export { manifest }

export const plugin = {
  name: 'task',
  inject: ['ui', 'shell'],
  apply(ctx: Context): void {
    ctx.effect(() => taskProgressSlot.set(TaskCard), 'task.progress-component')
    ctx.ui.addTopbarItem({
      id: 'task-entry',
      order: 10,
      component: () => <TaskIndicator ctx={ctx} />,
    })
  },
}
