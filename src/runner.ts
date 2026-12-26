import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process'

/** Keep passphrases and semantic client settings inside this process. */
export function childEnvironment(extra: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, ...extra }
  for (const key of Object.keys(env)) if (/^UNREMEMBER_(ENCRYPTION|SEMANTIC)_/i.test(key)) delete env[key]
  return env
}

/** Native executables never need a shell. Quote Windows command shims as one fixed command. */
export function runAgent(command: string, args: string[], opts: SpawnSyncOptionsWithStringEncoding) {
  if (process.platform !== 'win32' || /\.(exe|com)$/i.test(command)) {
    return spawnSync(command, args, { ...opts, shell: false, windowsHide: true })
  }
  const parts = [command, ...args]
  if (parts.some(s => /[\0\r\n"%!^&|<>]/.test(s))) throw new Error('请为 Windows 启动器选择简单的路径和参数，或直接使用 .exe')
  const line = parts.map(s => '"' + s + '"').join(' ')
  return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + line + '"'], {
    ...opts, shell: false, windowsVerbatimArguments: true, windowsHide: true,
  })
}
