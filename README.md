# GridHelm

GridHelm is a browser workspace for local Git repositories and Slurm clusters.
Use it to edit files, manage Git branches, submit and monitor jobs, and track
experiment runs.

## Start GridHelm on your Mac

1. Install Bun and Node.js 22.12 or newer. If you have Homebrew, run:

   ```sh
   brew install oven-sh/bun/bun
   brew install node
   ```

   You can also use the [Bun installer](https://bun.com/docs/installation) and
   the [Node.js installer](https://nodejs.org/en/download).

2. Open Terminal in the GridHelm folder and run:

   ```sh
   bun install --frozen-lockfile
   bun run dev
   ```

3. Leave Terminal running and open the full GridHelm link it prints. The link
   lets your browser sign in without a separate password. Use the new link
   each time you restart GridHelm and keep it private.

## Choose where your project lives

- **On your Mac:** Pick **Local Folder**, enter a display name, and paste the
  full path to your project folder. Use the root folder for Git. Local jobs
  run directly with Python 3, and Git operations use your installed Git.
- **On a server:** Pick **SSH Cluster** and follow the steps below. Slurm jobs
  require a Linux Slurm cluster. Windows SSH supports file editing and Git.

### SSH setup

1. Connect to your VPN if your server requires it. Open a second terminal
   **on your Mac**, replace the example SSH address with your usual one, and
   download the agent from the running app:

   ```sh
   target='user@server.example'
   curl -fsS http://127.0.0.1:3000/api/cluster/agent.py -o ~/Downloads/cluster_agent.py
   ```

2. Use the commands for your server. It needs Python 3.8 or newer, and Git
   must be on the server account's PATH if you want to use Git.

   **Linux server**

   ```sh
   ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$target" python3 --version
   ssh "$target" 'mkdir -p ~/bin'
   scp ~/Downloads/cluster_agent.py "${target}:bin/cluster_agent.py"
   ```

   **Windows server**

   ```sh
   ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$target" python --version
   scp ~/Downloads/cluster_agent.py "${target}:cluster_agent.py"
   ```

   The version check must work without a password or MFA prompt. If it
   fails on a first connection, run `ssh "$target"` and verify the host-key
   fingerprint with your server administrator before accepting it. If
   you use a custom port, use `ssh -p` and `scp -P`. For a jump host,
   use `-J` with both commands. Enter the same settings in GridHelm's
   **Jump host / Port** section. Verify the jump host’s key too and keep
   host-key checking enabled for that host in your SSH configuration.

3. In GridHelm, enter the same address as **SSH Target** and the full project
   folder on the server as **Worktree Path**. To find the path, SSH in, go to
   your project folder, and run `pwd` on Linux, `cd` in Windows Command
   Prompt, or `Get-Location` in PowerShell. Click **Connect**.

After updating GridHelm, download and upload the current agent again, then
reconnect. The agent runs under your SSH account.

GridHelm is a single-user app. Keep it on localhost and open trusted
projects. See [Security](SECURITY.md) for the trust model.

## Jobs and Git

GPU utilization comes from NVIDIA devices on the connected machine. It does not measure scheduler availability.

GridHelm gives each Slurm submission a fresh working copy of its code snapshot.
Reference datasets and environments with explicit paths because snapshots omit
common large and private directories. Git snapshots also omit ignored untracked
files. A snapshot can contain up to 10,000 files and 512 MiB. Retained
snapshots have a 4 GiB and 100,000-file budget per local workspace or SSH
owner. GridHelm rejects new snapshots when that budget is full.

Job metadata and logs live under `.hub/` in the workspace. Shared projects
need inherited group write and traverse permissions there. GridHelm checks
those permissions before submitting to Slurm and keeps private run files
owner-only. Completed-job history uses Slurm accounting (`sacct`).
GridHelm matches attempts by their Slurm working directory. If the scheduler
does not supply that field, GridHelm shows unconfirmed status as unknown.

GridHelm can remove verified terminal working copies after 30 days, including
logs and artifacts inside those copies. Save outputs you want to keep outside
the working copy.

For **Commit**, select the files you reviewed and enter a message. If you
switch branches, review and select the files again. Let Commit finish before
running Git in another terminal or session. **Pull** uses rebase.
If GridHelm cannot resolve a conflict, run `git status` in a
terminal and finish the operation there. **Push** asks for confirmation and
updates only the current branch's tracked remote branch. Use the terminal
for workflows with a separate push remote or multiple push URLs.

Drafts can only be saved to their original branch. If you switch branches,
select your local folder again to resume Local Sync.

## Development

```sh
bun run lint
bun run build
bun run test
```

The tests use Python 3 and a temporary workspace. See [Security](SECURITY.md)
for the trust model and current limits.

To verify Windows SSH end to end after uploading the current agent, set
`GRIDHELM_TEST_WINDOWS_SSH` to the SSH target or config alias,
`GRIDHELM_TEST_WINDOWS_WORKTREE` to a full Windows workspace path, and
`GRIDHELM_TEST_WINDOWS_FILE` to a readable text file relative to it.
Then run `bun run test`. The check uses your SSH keys and known hosts.
