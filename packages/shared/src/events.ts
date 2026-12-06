// 跨插件的事件声明。
// 写在共用包里，发出方和监听方才对得上名字和参数。
/** 插件关闭的原因。 */
export type PluginDisableReason = 'disable' | 'shutdown'

declare module 'cordis' {
  interface Events {
    /**
     * 插件即将关闭。
     * disable 是用户关掉（或随依赖连带关掉），任务队列据此取消它排队或运行中的任务；
     * shutdown 是宿主整体退出，任务要留到重启之后。
     */
    'plugin/disable'(name: string, reason: PluginDisableReason): void
  }
}

export {}
