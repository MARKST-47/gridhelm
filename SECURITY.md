# Security

- Keep GridHelm on loopback (`127.0.0.1`) and keep its printed launch link
  private. Use trusted workspaces and scripts. Local jobs and Git hooks use
  your local account. SSH actions use your cluster account.
- Verify SSH host keys, including jump hosts. If you reuse a connection for
  MFA, keep its OpenSSH control socket in a private directory.
- Use a trusted project group for shared workspaces. Keep private run data
  under owner-only permissions and review copies created with older agents.
- Use MLflow authentication on a shared machine. Other local users can reach
  its forwarded port while the tunnel is open.

## Limits

Concurrent edits can still race. Local cancellation stops the tracked Python
process, and descendants may keep running. Log previews redact common secrets.
Keep credentials out of logs and batch scripts.
