/** What claude-remote's status watcher writes next to the context mirror, as <mirror>.status.json. */
export type RemoteStatus = {
  host: string;
  /** The project path, with the remote home shortened to ~. */
  path: string;
  tmuxSession: string;
  branch?: string;
  dirty?: number;
  ahead?: number;
  behind?: number;
  /** Name of the linked git worktree the project root is in. */
  worktree?: string;
  /** Windows of the tmux session, comma separated. */
  tmux?: string;
  /** A checksum of the instruction files; differs from the snapshot's when they changed since. */
  ctx?: string;
  /** The SSH connection that keeps the file current has ended. */
  offline?: boolean;
};

/** One entry of a remote directory. */
export type Entry = { name: string; isDir: boolean; size: number; isIgnored?: boolean };

/** The remote file tree: listed directories by path relative to the project root ("" is the root). */
export type Tree = {
  dirs: Record<string, Entry[]>;
  expanded: string[];
  /** git status --short codes by path relative to the project root, such as "M", "A", "D" or "??". */
  git: Record<string, string>;
  error?: string;
  isLoading: boolean;
};

/** One remote instruction file as mcp__remote__context lists it. */
export type RemoteFile = { label: string; path: string; kind: "user" | "project" | "local" };

/** The session's CLAUDE.md snapshot of the remote instruction files: claude-remote writes it at launch, /remote-context rewrites it. */
export type Snapshot = {
  files: RemoteFile[];
  /** The status checksum when the snapshot was taken. */
  ctx?: string;
  /** Subdirectories whose CLAUDE.md files /remote-context <dir> added. */
  dirs: string[];
  isOff: boolean;
  /** The snapshot's checksum is known. files lists what the last /remote-context saved; empty before one. */
  isLoaded: boolean;
  isLoading: boolean;
  error?: string;
};

declare module "claude-code" {
  interface PluginState {
    "remote-status": { status: RemoteStatus | null; tree: Tree; snapshot: Snapshot };
  }
}
