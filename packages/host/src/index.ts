// 宿主包的出口。测试和启动脚本从这里取。
export { createHost } from './app'
export type { Host, HostOptions } from './app'
export { resolveRuntimePaths } from './paths'
export type { RuntimePaths, RuntimePathOptions } from './paths'
export { builtinPlugins, createBuiltinPlugins } from './builtins'
export type { BuiltinOptions } from './builtins'
export { PluginRuntime, validatePluginDefinitions } from './plugin-runtime'
export type { PluginDefinition, HostEnv } from './plugin-runtime'
