# Security

GridHelm is a single-user app that listens on `127.0.0.1`. Keep it on your
machine and use trusted workspaces and scripts. Local jobs and Git hooks run
with your local account's permissions. Cluster jobs and file operations use
your SSH account's permissions.

## Shared cluster workspaces

Use a trusted project group and configure inherited group access for shared
`.hub/` directories. New snapshots, working copies, private job records, and
run notes are owner-only on the cluster. Review permissions on copies made
with older versions. Use the current agent from the [setup guide](README.md#connect-to-a-cluster).

## Current limits

- File saves check for changes, but concurrent edits can still race.
- Local cancellation stops the tracked Python process. Descendant processes can
  keep running.
- The production app has no Content Security Policy yet.
- Live Slurm and two-user shared-storage behavior still need verification on
  the target cluster.
