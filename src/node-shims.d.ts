// Minimal Node declarations for the trusted worker: the plugin only needs to
// tail Claude Code transcripts, and shipping @types/node would add thousands of
// files to the plugin bundle.
declare module 'node:fs/promises' {
  export interface FileHandle {
    read(
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number
    ): Promise<{ bytesRead: number }>
    close(): Promise<void>
  }
  export function readdir(path: string): Promise<string[]>
  export function stat(path: string): Promise<{ mtimeMs: number; size: number }>
  export function open(path: string, flags?: string): Promise<FileHandle>
}

declare module 'node:os' {
  export function homedir(): string
}

declare module 'node:path' {
  export function join(...parts: string[]): string
}
