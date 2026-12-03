export function parseSshWorkspace(workspace: string) {
  if (/^[A-Za-z]:[\\/]/.test(workspace)) {
    if (/[\x00-\x1f<>:"|?*]/.test(workspace.slice(2))) return null;
    const hexPath = Buffer.from(workspace, 'utf8').toString('hex');
    // OpenSSH passes a command string through the remote shell. Keep the path
    // out of both cmd.exe and PowerShell quoting and expansion.
    const code = "import os,runpy,sys; from pathlib import Path; " +
      "workspace=Path(bytes.fromhex('" + hexPath + "').decode('utf-8')).resolve(strict=True); " +
      "workspace.is_dir() or sys.exit('Worktree Path must be a directory'); " +
      "os.environ['GRIDHELM_WORKSPACE']=str(workspace); " +
      "runpy.run_path(str(Path.home() / 'cluster_agent.py'),run_name='__main__')";
    return { windows: true, command: 'python -X utf8 -u -c "' + code + '"' };
  }
  if (!workspace || /^[A-Za-z]:/.test(workspace) || /[\x00-\x1f\x7f]/.test(workspace)) return null;
  const quoted = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  const remotePath = workspace === '~' || workspace.startsWith('~/')
    ? '"$HOME"' + quoted(workspace.slice(1)) : quoted(workspace);
  return { windows: false, command: 'GRIDHELM_WORKSPACE=' + remotePath + ' python3 ~/bin/cluster_agent.py' };
}
export const sshAgentUnavailable = 'GridHelm could not reach the SSH agent. Check the workspace path and install the current agent.';

export function sshConnectionMessage(stderr: string, wasConnected = false): string {
  if (wasConnected) return 'SSH connection interrupted. Reconnect to resume cluster updates.';
  if (/remote host identification has changed|host key .*has changed/i.test(stderr)) {
    return 'The SSH host key changed. Verify the new key with your server administrator before reconnecting.';
  }
  if (/host key verification failed|no .*host key is known/i.test(stderr)) {
    return 'The SSH host key is unverified. Verify it in your terminal before reconnecting.';
  }
  if (/permission denied \([^)]*\)|authentication failed|too many authentication failures/i.test(stderr)) {
    return 'SSH authentication failed. Check that key-based SSH works in your terminal.';
  }
  if (/connection refused|timed? out|could not resolve hostname|no route to host|network is unreachable/i.test(stderr)) {
    return 'The SSH server could not be reached. Check the address, port, VPN, and jump host.';
  }
  if (/worktree path must be a directory/i.test(stderr)) {
    return 'The SSH workspace folder does not exist or cannot be opened. Check the Worktree Path.';
  }
  return sshAgentUnavailable;
}
