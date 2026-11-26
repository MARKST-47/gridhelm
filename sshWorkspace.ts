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
    return { windows: true, agentPath: 'cluster_agent.py in your Windows home folder', command: 'python -X utf8 -u -c "' + code + '"' };
  }
  if (/^[A-Za-z]:/.test(workspace) || !/^[A-Za-z0-9._/~:-]+$/.test(workspace)) return null;
  return { windows: false, agentPath: '~/bin/cluster_agent.py', command: 'GRIDHELM_WORKSPACE=' + workspace + ' python3 ~/bin/cluster_agent.py' };
}
