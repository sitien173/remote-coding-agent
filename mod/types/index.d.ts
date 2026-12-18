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
  /** The SSH connection that keeps the file current has ended. */
  offline?: boolean;
};

declare module "claude-code" {
  interface PluginState {
    "remote-status": { status: RemoteStatus | null };
  }
}
