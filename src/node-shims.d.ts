// Minimal Node declarations for the trusted worker: the plugin only talks to
// Orca's local runtime socket and ships no @types/node dependency.
declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function writeFile(path: string, data: string): Promise<void>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...parts: string[]): string
}

declare module 'node:net' {
  export interface Socket {
    on(event: string, listener: (...args: any[]) => void): Socket
    write(data: string): boolean
    end(data?: string): void
    destroy(error?: Error): void
    setTimeout(ms: number, callback?: () => void): Socket
  }
  export interface Server {
    on(event: string, listener: (...args: any[]) => void): Server
    listen(path: string, callback?: () => void): Server
    close(callback?: () => void): Server
  }
  export function createConnection(path: string, listener?: () => void): Socket
  export function createServer(listener?: (socket: Socket) => void): Server
}

declare const process: {
  env: Record<string, string | undefined>
  platform: string
  pid: number
}
