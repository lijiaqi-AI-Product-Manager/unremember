import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process'
import { join } from 'node:path'

/** Keep passphrases and semantic client settings inside this process. */
export function childEnvironment(extra: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, ...extra }
  for (const key of Object.keys(env)) if (/^UNREMEMBER_(ENCRYPTION|SEMANTIC)_/i.test(key)) delete env[key]
  return env
}

/** Native executables never need a shell. Quote Windows command shims as one fixed command. */
function invocation(command: string, args: string[]) {
  if (process.platform !== 'win32' || /\.(exe|com)$/i.test(command)) {
    return { command, args, windowsVerbatimArguments: false }
  }
  const parts = [command, ...args]
  if (parts.some(s => /[\0\r\n"%!^&|<>]/.test(s))) throw new Error('请为 Windows 启动器选择简单的路径和参数，或直接使用 .exe')
  const line = parts.map(s => '"' + s + '"').join(' ')
  return {
    command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', '"' + line + '"'],
    windowsVerbatimArguments: true,
  }
}

export function runAgent(command: string, args: string[], opts: SpawnSyncOptionsWithStringEncoding) {
  const cmd = invocation(command, args)
  return spawnSync(cmd.command, cmd.args, { ...opts, shell: false, windowsVerbatimArguments: cmd.windowsVerbatimArguments, windowsHide: true })
}

type ProbeOptions = { cwd: string; env: NodeJS.ProcessEnv; timeout: number }

/** The launcher and its workers must finish before temporary data can be removed. */
export function runProbe(command: string, args: string[], opts: ProbeOptions): Promise<string> {
  const cmd = invocation(command, args)
  return new Promise((resolve, reject) => {
    const win = process.platform === 'win32'
    const child = spawn(cmd.command, cmd.args, {
      cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true, windowsVerbatimArguments: cmd.windowsVerbatimArguments, detached: !win,
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let stopped = false
    const stop = () => {
      if (stopped) return
      stopped = true
      const pid = child.pid
      if (pid && pid > 0 && child.exitCode === null && child.signalCode === null) {
        if (win) {
          const kill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
          const r = spawnSync(kill, ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 4000 })
          if (r.status !== 0) child.kill()
        } else {
          try { process.kill(-pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
        }
      }
      child.stdout.destroy()
    }
    const timer = setTimeout(stop, opts.timeout)
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) stop()
      else chunks.push(chunk)
    })
    child.once('error', () => {
      clearTimeout(timer)
      reject(new Error('probe unavailable'))
    })
    child.once('close', status => {
      clearTimeout(timer)
      if (stopped || status !== 0) reject(new Error('probe interrupted'))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })
}
