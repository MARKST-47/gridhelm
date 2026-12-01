# GridHelm

GridHelm is a browser workspace for local Git repositories and Slurm clusters.
Use it to edit files, manage Git branches, submit and monitor jobs, and track
experiment runs.

## Run locally

Install Bun and Node.js 22.12 or newer. From the project directory, run

```sh
bun install --frozen-lockfile
bun run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). GridHelm is a
single-user app that listens on loopback. Open projects you trust, since
Local Folder mode uses the server process's filesystem and Git permissions.

- **Local Folder** opens a directory on the machine running GridHelm. Enter a
  username and the folder path. Local jobs need Python 3 on PATH, and Git
  operations need Git on that machine. Local Folder runs Python directly.
  Use SSH Cluster for Slurm jobs, even if Slurm is installed locally.

## Connect to a cluster

1. **Connect to your university VPN** if you normally need it for SSH. Run
   GridHelm on the machine connected to the VPN. Use the same SSH address you
   use in your terminal, such as `user@login.cluster.example`.
2. **Find your project folder on the cluster.** SSH in as usual, go to the
   directory with your code, and run `pwd`. Copy the full path it prints.
   GridHelm uses that folder to browse your files and run jobs. Then type
   `exit` to return to your own machine.
3. **Install the GridHelm agent once.** On the GridHelm sign-in screen,
   download `cluster_agent.py`. Open a terminal on your machine in the
   folder where it downloaded, then run these commands with your SSH address:

   ```sh
   ssh user@login.cluster.example "mkdir -p ~/bin"
   scp cluster_agent.py user@login.cluster.example:bin/cluster_agent.py
   ```

   GridHelm starts the agent over SSH with the server's `python3`. Use Python 3,
   version 3.8 or later. Python 3.14 is included. To check which version GridHelm
   will use, run `ssh user@login.cluster.example python3 --version` from your machine.
   Copy the latest script again after updating GridHelm, including when using
   Local Sync or resolving Git conflicts over SSH.
4. **Sign in.** Pick **SSH Cluster**, enter your SSH address in **SSH Target**,
   paste the path from `pwd` into **Worktree Path**, and click **Connect**.

GridHelm uses key-based SSH without login prompts. To check whether that works,
run `ssh -o BatchMode=yes user@login.cluster.example true` from your machine.
If it fails, your terminal login may depend on an interactive password or MFA
prompt that GridHelm cannot answer.

### Connect to a Windows workstation

Windows OpenSSH can open a remote workspace for file editing and Git. Install
Python 3.8 or newer on Windows and confirm that
`ssh username@192.0.2.10 python --version` works from your Mac. For Git
operations, Git for Windows must also be on the SSH account's PATH.

Download the current `cluster_agent.py` from the GridHelm sign-in screen.
If it downloaded to your Mac's Downloads folder, upload it straight to your
Windows home folder:

```sh
scp ~/Downloads/cluster_agent.py username@192.0.2.10:cluster_agent.py
```

In **SSH Cluster**, use the same SSH target and enter a full Windows path such
as `C:\Users\username\My Project` in **Worktree Path**. Click **Connect**.
SSH authentication must work without an interactive prompt. Job submission
requires a Slurm cluster.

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

In the Git panel, select the files you reviewed before committing. GridHelm
blocks private paths and asks you to resolve unrelated staged changes first.
Finish in-progress merges and cherry-picks with Git directly.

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
