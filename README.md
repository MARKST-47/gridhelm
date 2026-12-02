# GridHelm

GridHelm is a local browser workspace for editing project files, submitting
jobs, and tracking experiment results. Use it with a local folder or over SSH
with a Slurm cluster.

## Start GridHelm

Install [Bun](https://bun.com/docs/installation) and
[Node.js](https://nodejs.org/en/download) 22.12 or newer. Open a terminal in the
GridHelm folder and run:

```sh
bun install --frozen-lockfile
bun run dev
```

Leave the terminal open and use the full private link it prints. Use the new
link each time you restart GridHelm.

For a project on your computer, choose **Local Folder** and enter its full
path. Install Git to use Git features and Python 3 to run jobs locally.

## SSH setup

1. Connect to your VPN if needed. From your computer, run your usual
   `ssh user@server.example` command with your real username and hostname.
   Verify the server's host key with your administrator on first connection.
   The server needs Python 3.8 or newer and Git for Git features.
2. In GridHelm, choose **SSH Cluster** and download `cluster_agent.py` from the
   setup panel. The agent gives GridHelm access to your project and Slurm
   through your existing SSH account. Open a terminal in the download folder
   and use the commands for the **server's** operating system.

   Linux server:

   ```sh
   ssh user@server.example 'mkdir -p ~/bin'
   scp cluster_agent.py user@server.example:bin/cluster_agent.py
   ```

   Here `~/bin` is a folder in your home directory on the server.

   Windows server:

   ```sh
   scp cluster_agent.py user@server.example:cluster_agent.py
   ```

   This copies the agent to your home directory on the Windows server.
   For a custom port, use `ssh -p PORT` and `scp -P PORT`. For a jump host,
   add `-J JUMP_HOST` to both commands.
3. Enter the same **SSH Target**, port, and jump host in GridHelm. Set
   **Worktree Path** to the full project folder on the server. Run `pwd` in
   your server shell or `Get-Location` in PowerShell to find it. Click
   **Connect**.

Slurm jobs require a Linux Slurm cluster. Windows SSH workspaces support files
and Git. Re-upload the agent after updating GridHelm.

### SSH sign-in and MFA

GridHelm uses noninteractive SSH by default. Use a key or certificate your
cluster accepts. On macOS or Linux, if your cluster
permits connection reuse, create a private directory with
`mkdir -p -m 700 ~/.ssh/gridhelm-sockets` and add this to your OpenSSH config:

```sshconfig
Host server.example
  ControlPath ~/.ssh/gridhelm-sockets/%C
```

Run `ssh -a -x -M -N user@server.example` with the same port and jump host as
GridHelm. Complete MFA and leave that terminal open. From a second terminal,
start GridHelm with `GRIDHELM_SSH_REUSE_MASTER=1 bun run dev`.

## Jobs and files

- Each GridHelm job runs from a snapshot of saved files. Use explicit paths for
  datasets and environments. Snapshots omit common data and private folders.
- Shared workspaces need group write and traverse permissions on `.hub/`.
  Slurm logs are in the run directory under `.hub/runs/`. View individual
  array task logs over SSH. Copy outputs you
  want to keep. GridHelm may remove finished working copies after 30 days.
- Local Sync uploads edits to existing text files. Choose the matching local
  project and branch. Use your terminal for Git operations that need manual
  conflict resolution. GridHelm's **Pull** uses rebase.
- MLflow is optional. Run it locally against the workspace's `.mlflow` store
  or use a cluster-approved service. Keep MLflow off login nodes.

## Development

```sh
bun run lint
bun run build
bun run test
```

Tests use Git, Python 3, and temporary workspaces. See [Security](SECURITY.md)
for the trust model and current limits.
