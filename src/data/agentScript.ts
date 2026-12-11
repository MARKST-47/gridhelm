export const CLUSTER_AGENT_PROTOCOL = 5;

export const CLUSTER_AGENT_PY = `#!/usr/bin/env python3
"""
GridHelm Cluster Agent — Single-file, zero-dependency Python 3 agent.
Runs in user space over a single reused SSH stdio tunnel (< 30 MB RAM).
"""

import json
import getpass
import hashlib
from contextlib import contextmanager
import os
import re
import shutil
import shlex
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

WORKSPACE_ROOT = Path(os.environ.get("GRIDHELM_WORKSPACE", ".")).resolve()
unrecorded_job_ids = set()
SNAPSHOT_MAX_FILES = 10000
SNAPSHOT_MAX_BYTES = 512 * 1024 * 1024
INLINE_FILE_MAX_BYTES = 2 * 1024 * 1024
RETAINED_SNAPSHOT_MAX_FILES = 100000
RETAINED_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024 * 1024
RUN_RETENTION_SECONDS = 30 * 24 * 60 * 60
last_retention_check = 0

if os.name == "posix":
    import fcntl


def invalid_windows_name(name):
    if hasattr(os.path, "isreserved"):
        return os.path.isreserved(name)
    return ":" in name or name.endswith((".", " ")) or Path(name).is_reserved()


def slurm_environment():
    return {
        key: value for key, value in os.environ.items()
        if key not in {"SLURM_CLUSTERS", "SLURM_TIME_FORMAT", "SBATCH_CLUSTERS", "SCANCEL_CLUSTERS"}
        and not key.startswith(("SQUEUE_", "SACCT_", "SCANCEL_"))
    }


SLURM_SEPARATOR = chr(31)
unsupported_scheduler_json = set()


def run_cmd(args, cwd=None, timeout=15, trim=True):
    try:
        proc = subprocess.run(
            args,
            cwd=str(cwd or WORKSPACE_ROOT),
            capture_output=True,
            encoding="utf-8" if trim else None,
            errors="surrogateescape" if trim else None,
            timeout=timeout,
            env=slurm_environment() if args[0] in {"squeue", "sacct", "scancel"} else None,
        )
    except FileNotFoundError:
        return 127, "", f"{args[0]} is unavailable"
    if trim:
        return proc.returncode, proc.stdout.strip(), proc.stderr.strip()
    return proc.returncode, proc.stdout.decode("utf-8", errors="surrogateescape"), proc.stderr.decode("utf-8", errors="replace").strip()


def is_protected_secret_name(name: str) -> bool:
    low = name.lower()
    return (
        low in {".ssh", ".aws"}
        or ((low == ".env" or low.startswith(".env.")) and low != ".env.example")
        or low.endswith((".pem", ".key", ".p12", ".pfx"))
    )


def resolve_safe_path(rel_path: str, internal=False) -> Path:
    relative = Path(rel_path)
    if relative.anchor or ".." in relative.parts:
        raise ValueError("Invalid workspace path")
    target = WORKSPACE_ROOT
    for part in relative.parts:
        if not internal and (part.lower() in {".git", ".hub"} or is_protected_secret_name(part)):
            raise ValueError("Workspace metadata is private")
        if os.name == "nt" and invalid_windows_name(part):
            raise ValueError("Invalid Windows workspace path")
        target = target / part
        try:
            info = target.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or (
            os.name == "nt" and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
        ):
            raise ValueError("Workspace links are not supported")
        if os.name == "nt":
            target = target.resolve()
            target.relative_to(WORKSPACE_ROOT)
            if not internal and (target.name.lower() in {".git", ".hub"} or is_protected_secret_name(target.name)):
                raise ValueError("Workspace metadata is private")
    return target


def get_rss_mb() -> float:
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    return round(int(line.split()[1]) / 1024.0, 1)
    except OSError:
        pass
    return 14.0


def list_folder(rel_path="."):
    target = resolve_safe_path(rel_path)
    entries = []
    skip = {".git", "__pycache__", "checkpoints", ".venv", ".hub", "node_modules"}
    for entry in sorted(os.scandir(target), key=lambda e: (not e.is_dir(), e.name)):
        if entry.name.lower() in skip or is_protected_secret_name(entry.name) or entry.name.startswith(".gridhelm-save-") or entry.is_symlink():
            continue
        info = entry.stat(follow_symlinks=False)
        if os.name == "nt" and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            continue
        entries.append({
            "name": entry.name,
            "path": os.path.relpath(entry.path, WORKSPACE_ROOT).replace("\\\\", "/"),
            "isDir": entry.is_dir(),
            "mtimeMs": int(info.st_mtime * 1000),
            "sizeBytes": info.st_size,
        })
    return entries


def read_git_blob(spec: str):
    rc, oid, _ = run_cmd(["git", "rev-parse", "--verify", "--quiet", spec])
    if rc != 0 or not re.fullmatch(r"[0-9a-f]{40,64}", oid):
        return 1, ""
    rc, obj_type, _ = run_cmd(["git", "cat-file", "-t", oid])
    if rc != 0 or obj_type != "blob":
        return 1, ""
    rc, size_out, _ = run_cmd(["git", "cat-file", "-s", oid])
    if rc != 0:
        return 1, ""
    try:
        if int(size_out.strip()) > INLINE_FILE_MAX_BYTES:
            return 2, ""
    except ValueError:
        return 1, ""
    rc, blob, _ = run_cmd(["git", "cat-file", "blob", oid], trim=False)
    return rc, blob


def read_file(rel_path: str):
    target = resolve_safe_path(rel_path)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(target, flags)
    with os.fdopen(fd, "rb") as fh:
        info = os.fstat(fh.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > INLINE_FILE_MAX_BYTES:
            raise ValueError("Only regular files up to 2 MB can be opened in the editor")
        raw = fh.read(INLINE_FILE_MAX_BYTES + 1)
        if len(raw) > INLINE_FILE_MAX_BYTES:
            raise ValueError("Only regular files up to 2 MB can be opened in the editor")
    content = raw.decode("utf-8", errors="replace")
    rc, head_content = read_git_blob(f"HEAD:{rel_path}")
    head_unavailable = rc == 2
    rc_ours, ours = read_git_blob(f":2:{rel_path}")
    rc_theirs, theirs = read_git_blob(f":3:{rel_path}") if rc_ours == 0 else (1, "")
    has_conflict = rc_ours == 0 and rc_theirs == 0
    rc_dir, git_dir, _ = run_cmd(["git", "rev-parse", "--absolute-git-dir"]) if has_conflict else (1, "", "")
    return {
        "path": rel_path,
        "content": ours if has_conflict else content,
        "headContent": "" if head_unavailable else (head_content if rc == 0 else content),
        "headUnavailable": head_unavailable,
        "hasConflict": has_conflict,
        "rebaseConflict": (
            (Path(git_dir) / "rebase-merge").is_dir() or (Path(git_dir) / "rebase-apply" / "rebasing").is_file()
        ) if rc_dir == 0 else None,
        "incomingContent": theirs if has_conflict else None,
        "mtimeMs": int(info.st_mtime * 1000),
        "sizeBytes": info.st_size,
    }


def write_file(rel_path: str, content: str, expected_mtime_ms=None, create_only=False, sync=False, expected_branch=None):
    target = resolve_safe_path(rel_path)
    if len(content.encode("utf-8")) > INLINE_FILE_MAX_BYTES:
        raise ValueError("Only files up to 2 MB can be saved in the editor")
    if create_only:
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("x", encoding="utf-8", newline="") as output:
            output.write(content)
        saved = target.stat()
        return {"ok": True, "mtimeMs": int(saved.st_mtime * 1000), "sizeBytes": saved.st_size}

    def file_stat():
        try:
            return resolve_safe_path(rel_path).lstat()
        except FileNotFoundError:
            return None

    def conflict(info):
        if info is None or not stat.S_ISREG(info.st_mode):
            return {"conflict": True, "error": "File was removed or replaced since you opened it.", "serverContent": ""}
        result = {
            "conflict": True,
            "error": "File changed on server since you opened it.",
            "serverMtimeMs": int(info.st_mtime * 1000),
        }
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(target, flags)
        except OSError:
            return result
        with os.fdopen(fd, "rb") as updated:
            fd_info = os.fstat(updated.fileno())
            if not stat.S_ISREG(fd_info.st_mode) or revision(fd_info, descriptor=True) != revision(info, descriptor=True):
                return result
            data = updated.read(INLINE_FILE_MAX_BYTES + 1)
        if len(data) > INLINE_FILE_MAX_BYTES:
            result["error"] = "File changed and now exceeds 2 MB. Save your draft elsewhere and inspect the server version over SSH."
        else:
            result["serverContent"] = data.decode("utf-8", errors="replace")
        return result

    def revision(info, descriptor=False):
        if info is None:
            return None
        # Windows can report different ctimes for the same path and open descriptor.
        return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns) + (() if descriptor and os.name == "nt" else (info.st_ctime_ns,))

    original = file_stat()
    if (original is not None and not stat.S_ISREG(original.st_mode)) or (
        expected_mtime_ms is not None and (original is None or int(original.st_mtime * 1000) != int(expected_mtime_ms))
    ):
        return conflict(original)
    if original is not None and not os.access(target, os.W_OK):
        raise PermissionError("The workspace file is not writable")
    if not sync and ("\\n" in content or "\\r" in content) and original is not None:
        # The editor normalizes newlines. Keep the convention used on disk.
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        detected_ending = None
        with os.fdopen(os.open(target, flags), "rb") as existing:
            scanned = 0
            carry_cr = False
            while scanned < INLINE_FILE_MAX_BYTES:
                chunk = existing.read(min(4096, INLINE_FILE_MAX_BYTES - scanned))
                if not chunk:
                    if carry_cr:
                        detected_ending = "\\r"
                    break
                scanned += len(chunk)
                if carry_cr:
                    detected_ending = "\\r\\n" if chunk.startswith(b"\\n") else "\\r"
                    break
                if chunk.endswith(b"\\r") and b"\\n" not in chunk[:-1] and b"\\r" not in chunk[:-1]:
                    carry_cr = True
                    continue
                match = re.search(br"\\r\\n|\\n|\\r", chunk)
                if match:
                    detected_ending = match.group().decode("ascii")
                    break
            if detected_ending is None and carry_cr:
                detected_ending = "\\r"
        if detected_ending:
            content = re.sub(r"\\r\\n|\\n|\\r", detected_ending, content)
    def check_write():
        if expected_branch is not None and current_branch() != expected_branch:
            return {"branchChanged": True, "syncPaused": sync,
                    "error": "The branch no longer matches this edit. Switch back to the original branch before saving."}
        current = file_stat()
        if revision(current) != revision(original):
            return conflict(current)
        return None

    data = content.encode("utf-8")
    target.parent.mkdir(parents=True, exist_ok=True)
    can_replace = original is None
    if original is not None and hasattr(os, "listxattr") and original.st_nlink == 1:
        parent = target.parent.stat()
        group = parent.st_gid if parent.st_mode & stat.S_ISGID else os.getegid()
        try:
            can_replace = (original.st_uid == os.geteuid() and original.st_gid == group
                           and not os.listxattr(target) and not os.listxattr(target.parent))
        except OSError:
            pass
    if can_replace:
        fd, temporary = tempfile.mkstemp(prefix=".gridhelm-save-", dir=target.parent)
        try:
            with os.fdopen(fd, "wb") as output:
                output.write(data)
            rejected = check_write()
            if rejected:
                return rejected
            if original is not None:
                os.chmod(temporary, original.st_mode & 0o777)
            os.replace(temporary, target)
        finally:
            Path(temporary).unlink(missing_ok=True)
    else:
        # Keep the existing inode when replacement could change access.
        rejected = check_write()
        if rejected:
            return rejected
        flags = os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(target, flags), "r+b") as output:
            if revision(os.fstat(output.fileno()), descriptor=True) != revision(original, descriptor=True):
                return conflict(file_stat())
            output.write(data)
            output.truncate()
    saved = target.stat()
    return {"ok": True, "mtimeMs": int(saved.st_mtime * 1000), "sizeBytes": saved.st_size}


def current_branch():
    rc, ref, _ = run_cmd(["git", "symbolic-ref", "--quiet", "HEAD"])
    if rc == 0 and ref.startswith("refs/heads/"):
        return ref[len("refs/heads/"):]
    standalone = not os.environ.get("GIT_DIR") and not any(
        os.path.lexists(parent / ".git") for parent in (WORKSPACE_ROOT, *WORKSPACE_ROOT.parents)
    )
    return "main" if standalone else None


def git_overview():
    branch = current_branch() or "HEAD"
    _, branches_raw, _ = run_cmd(["git", "branch", "--format=%(refname:short)"])
    _, status_raw, _ = run_cmd(
        ["git", "--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], trim=False,
    )
    _, log_raw, _ = run_cmd(["git", "log", "-z", "-n", "12", "--pretty=format:%H%x00%h%x00%an%x00%s%x00%cr"], trim=False)
    dirty_paths = []
    conflict_paths = []
    for line in status_raw.split(chr(0)):
        if not line:
            continue
        code = line[:2]
        p = line[3:]
        if is_protected_git_path(p):
            continue
        if "U" in code or code in {"AA", "DD"}:
            conflict_paths.append(p)
        else:
            dirty_paths.append(p)
    commits = []
    fields = log_raw.split(chr(0))
    for i in range(0, len(fields) - 4, 5):
        commit, short, author, message, timestamp = fields[i:i + 5]
        commits.append({"hash": commit, "shortHash": short, "author": author or "unknown",
                        "message": message, "timestamp": timestamp, "branch": branch})
    return {
        "currentBranch": branch,
        "branches": [b for b in branches_raw.splitlines() if b] or [branch],
        "dirtyPaths": dirty_paths,
        "conflictPaths": conflict_paths,
        "commits": commits,
    }


def is_protected_git_path(path):
    for name in path.lower().split("/"):
        if name in {".git", ".hub", ".ssh", ".aws", ".mlflow", ".venv", ".env"}:
            return True
        if name.startswith(".env.") and name != ".env.example":
            return True
        if name.endswith((".pem", ".key", ".p12", ".pfx")):
            return True
    return False


def resolve_conflict(rel_path, resolution):
    if is_protected_git_path(rel_path.replace(chr(92), "/")):
        raise ValueError("Private workspace files cannot be staged through GridHelm.")
    target = resolve_safe_path(rel_path)
    deadline = time.monotonic() + 25

    def run_git(args, trim=True):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError("Merge resolution reached its deadline. Check Git status before retrying.")
        try:
            return run_cmd(args, timeout=min(remaining, 15), trim=trim)
        except subprocess.TimeoutExpired:
            raise ValueError("A Git command reached its deadline. Check Git status before retrying.") from None

    rc_ours, ours, _ = run_git(["git", "show", ":2:" + rel_path], trim=False)
    rc_theirs, theirs, _ = run_git(["git", "show", ":3:" + rel_path], trim=False)
    if rc_ours or rc_theirs:
        raise ValueError("This file no longer has both sides of a conflict.")
    git = ["git", "--literal-pathspecs"]
    if resolution == "both":
        rc, base, _ = run_git(["git", "show", ":1:" + rel_path], trim=False)
        with tempfile.TemporaryDirectory() as directory:
            inputs = [Path(directory) / name for name in ("ours", "base", "theirs")]
            for destination, content in zip(inputs, (ours, base if rc == 0 else "", theirs)):
                destination.write_bytes(content.encode("utf-8", errors="surrogateescape"))
            rc, merged, error = run_git(["git", "merge-file", "--union", "-p", *map(str, inputs)], trim=False)
            if rc:
                raise ValueError(error or "Could not combine both sides.")
            target.write_bytes(merged.encode("utf-8", errors="surrogateescape"))
    elif resolution in {"current", "incoming"}:
        side = "--theirs" if resolution == "incoming" else "--ours"
        rc, _, error = run_git(git + ["checkout", side, "--", rel_path])
        if rc:
            raise ValueError(error or "Could not check out the chosen side.")
    else:
        raise ValueError("Invalid conflict resolution.")
    rc, _, error = run_git(git + ["add", "--", rel_path])
    if rc:
        raise ValueError(error or "Could not stage the resolved file.")
    return {"ok": True}


def commit_reviewed_paths(message, paths, expected_branch):
    if not expected_branch or current_branch() != expected_branch:
        return {"ok": False, "branchChanged": True}
    if not isinstance(paths, list) or not paths or any(not isinstance(p, str) or not p for p in paths):
        return {"ok": False, "reason": "selection_changed"}
    if any(is_protected_git_path(p) for p in paths):
        return {"ok": False}
    for path in paths:
        target = resolve_safe_path(path)
        if target.is_dir() or target.relative_to(WORKSPACE_ROOT).as_posix() != path:
            return {"ok": False, "reason": "selection_changed"}

    pathspec = ["git", "--literal-pathspecs"]
    staged_args = ["git", "diff", "--cached", "--no-renames", "--name-only", "-z", "--"]
    rc, staged, _ = run_cmd(staged_args, trim=False)
    if rc:
        return {"ok": False}
    if set(filter(None, staged.split(chr(0)))) - set(paths):
        return {"ok": False, "reason": "other_staged_files"}

    rc, known, _ = run_cmd(
        pathspec + ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--"] + paths, trim=False,
    )
    if rc or set(filter(None, known.split(chr(0)))) != set(paths):
        return {"ok": False, "reason": "selection_changed"}
    if current_branch() != expected_branch:
        return {"ok": False, "branchChanged": True}
    rc, _, _ = run_cmd(pathspec + ["add", "-A", "--"] + paths)
    if rc:
        return {"ok": False}

    rc, staged, _ = run_cmd(staged_args, trim=False)
    staged_paths = set(filter(None, staged.split(chr(0))))
    if rc or staged_paths - set(paths):
        return {"ok": False, "reason": "other_staged_files"}
    if not staged_paths:
        return {"ok": False, "reason": "selection_changed"}
    if current_branch() != expected_branch:
        return {"ok": False, "branchChanged": True}
    rc, _, _ = run_cmd(pathspec + ["commit", "--only", "-m", message, "--"] + paths)
    if rc < 0:
        return {"ok": False, "interrupted": True}
    return {"ok": rc == 0}


def snapshot_path(snap_id: str):
    if not re.fullmatch(r"snap-[a-f0-9]{16}", snap_id):
        raise ValueError("Invalid snapshot ID")
    return resolve_safe_path(f".hub/snapshots/{snap_id}", internal=True)


def preflight_hub(*directories):
    workspace = WORKSPACE_ROOT.stat()
    hub = WORKSPACE_ROOT / ".hub"
    hub_info = hub.lstat() if hub.exists() else None
    shared_group = None
    if os.name == "posix":
        if workspace.st_mode & 0o030 == 0o030:
            shared_group = workspace.st_gid
        elif hub_info and stat.S_ISDIR(hub_info.st_mode) and hub_info.st_mode & 0o030 == 0o030:
            shared_group = hub_info.st_gid
    for relative in (".hub", *(f".hub/{directory}" for directory in directories)):
        try:
            path = resolve_safe_path(relative, internal=True)
            if shared_group is None:
                path.mkdir(mode=0o700, exist_ok=True)
            else:
                # Keep the project group accessible even when the SSH user has a private umask.
                previous_umask = os.umask(0o007)
                try:
                    path.mkdir(mode=0o2770)
                except FileExistsError:
                    pass
                else:
                    info = path.lstat()
                    if info.st_gid != shared_group:
                        os.chown(path, -1, shared_group)
                        os.chmod(path, stat.S_IMODE(info.st_mode) | stat.S_ISGID)
                finally:
                    os.umask(previous_umask)
                info = path.lstat()
                if info.st_gid != shared_group or info.st_mode & 0o070 != 0o070:
                    raise PermissionError(f"project group {shared_group} needs read, write, and traverse permission")
            with os.scandir(path) as entries:
                next(entries, None)
            fd, probe = tempfile.mkstemp(prefix=".gridhelm-write-check-", dir=path)
            try:
                with os.fdopen(fd, "wb") as output:
                    output.write(b"1")
                    output.flush()
                    os.fsync(output.fileno())
            finally:
                Path(probe).unlink(missing_ok=True)
        except (OSError, ValueError) as error:
            raise ValueError(
                f"GridHelm cannot write {relative}: {error}. "
                "Check workspace permissions and ask the project owner to configure inherited shared .hub permissions."
            ) from error


def excluded_snapshot_name(name):
    name = name.lower()
    return (
        name in {".git", ".hub", ".ssh", ".aws", "data", "checkpoints", "__pycache__", ".venv", "node_modules", ".mlflow", ".env"}
        or name.startswith(".env.") or name.endswith((".pem", ".key", ".p12", ".pfx"))
    )


def standalone_snapshot_paths(source, include_excluded=False):
    def raise_walk_error(error):
        raise error

    for directory, directories, files in os.walk(source, onerror=raise_walk_error):
        parent = Path(directory)
        directories[:] = [
            name for name in directories
            if (include_excluded or not excluded_snapshot_name(name)) and not (parent / name).is_symlink()
        ]
        for filename in files:
            yield (parent / filename).relative_to(source)


def snapshot_plan(source, git_source=False):
    paths = standalone_snapshot_paths(source)
    if git_source:
        rc, root, err = run_cmd(["git", "rev-parse", "--show-toplevel"], cwd=source, trim=False)
        git_root = Path(root.rstrip(chr(13) + chr(10))).resolve() if rc == 0 else None
        if git_root is not None and (git_root == source or git_root in source.parents):
            rc, output, err = run_cmd(["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], cwd=source, trim=False)
            if rc:
                raise ValueError("Cannot enumerate Git snapshot files: " + err)
            paths = (Path(name) for name in dict.fromkeys(output.split(chr(0))) if name)
        elif rc and any(os.path.lexists(parent / ".git") for parent in (source, *source.parents)):
            raise ValueError("Cannot inspect the Git workspace: " + err)

    files = []
    total_bytes = 0
    verified_dirs = set()
    for relative in paths:
        if relative.is_absolute() or ".." in relative.parts or any(excluded_snapshot_name(part) for part in relative.parts) or relative.name.startswith(".gridhelm-save-"):
            continue
        path = source
        parts = relative.parts
        for idx, part in enumerate(parts):
            path = path / part
            is_dir_part = idx < len(parts) - 1
            if is_dir_part and path in verified_dirs:
                continue
            if path.is_symlink():
                break
            if is_dir_part:
                verified_dirs.add(path)
        else:
            try:
                info = path.lstat()
            except FileNotFoundError:
                # A tracked file deleted from the working tree is absent from the snapshot.
                continue
            if not stat.S_ISREG(info.st_mode):
                continue
            total_bytes += info.st_size
            if len(files) >= SNAPSHOT_MAX_FILES or total_bytes > SNAPSHOT_MAX_BYTES:
                raise ValueError("Snapshot exceeds 10,000 files or 512 MiB. Remove or Git-ignore large generated files.")
            files.append((relative, info.st_size))
    return files


def copy_snapshot_contents(source, target, files):
    for relative, size in files:
        original = source / relative
        destination = target / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(original, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as input_file:
            info = os.fstat(input_file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size != size:
                raise ValueError("Snapshot source changed during copying. Retry with a stable workspace.")
            with destination.open("xb") as output:
                remaining = size
                while True:
                    chunk = input_file.read(min(1024 * 1024, remaining + 1))
                    if len(chunk) > remaining or (not chunk and remaining):
                        raise ValueError("Snapshot source changed during copying. Retry with a stable workspace.")
                    if not chunk:
                        break
                    output.write(chunk)
                    remaining -= len(chunk)
            os.chmod(destination, stat.S_IMODE(info.st_mode) & 0o777)


def check_retained_snapshot_budget(directory, planned):
    count = len(planned)
    total_bytes = sum(size for _, size in planned)
    def check_budget():
        if count > RETAINED_SNAPSHOT_MAX_FILES or total_bytes > RETAINED_SNAPSHOT_MAX_BYTES:
            raise ValueError("The retained snapshot budget is 100,000 files or 4 GiB per owner. Export unused snapshots before removing them.")

    check_budget()
    for snapshot in directory.glob("snap-*"):
        if not re.fullmatch(r"snap-[a-f0-9]{16}", snapshot.name):
            continue
        try:
            info = snapshot.lstat()
            if not stat.S_ISDIR(info.st_mode) or (os.name == "posix" and info.st_uid != os.getuid()):
                continue
            for relative in standalone_snapshot_paths(snapshot, include_excluded=True):
                info = (snapshot / relative).lstat()
                if stat.S_ISREG(info.st_mode):
                    count += 1
                    total_bytes += info.st_size
                    check_budget()
        except FileNotFoundError:
            continue


def create_snapshot(snap_id: str, entrypoint: str):
    source_script = resolve_safe_path(entrypoint)
    if not source_script.is_file():
        raise ValueError("Selected script does not exist")
    dest = snapshot_path(snap_id)
    preflight_hub("snapshots", "runs", "jobs", "job-summaries", "job-status")
    files = snapshot_plan(WORKSPACE_ROOT, git_source=True)
    if not any(relative == Path(entrypoint) for relative, _ in files):
        raise ValueError("Selected script was excluded from the snapshot")
    rc, commit_hash, _ = run_cmd(["git", "rev-parse", "--short", "HEAD"])
    rc_b, branch, _ = run_cmd(["git", "rev-parse", "--abbrev-ref", "HEAD"])
    _, changes, _ = run_cmd(["git", "status", "--porcelain"])
    with locked_run_state("snapshots.lock"):
        check_retained_snapshot_budget(dest.parent, files)
        dest.mkdir(mode=0o700)
        try:
            copy_snapshot_contents(WORKSPACE_ROOT, dest, files)
        except Exception:
            shutil.rmtree(dest)
            raise
    return {
        "id": snap_id,
        "commitHash": commit_hash if rc == 0 else "working",
        "branch": branch if rc_b == 0 else "main",
        "hasUncommittedPatch": bool(changes),
        "diffPreview": "Contains working tree changes." if changes else "Clean snapshot matching commit HEAD.",
        "snapshotPath": str(dest),
    }


def workdir_record_key(workdir):
    # Slurm can reuse numeric IDs. The private working directory identifies the attempt.
    path = Path(workdir)
    if path.parent != WORKSPACE_ROOT / ".hub/runs" or not re.fullmatch(r"snap-[0-9a-f]{16}-[a-z0-9_]+", path.name):
        return ""
    return hashlib.sha256(os.fsencode(path)).hexdigest()


def scheduler_json(args, timeout=5):
    if args[0] in unsupported_scheduler_json:
        return None
    rc, out, error = run_cmd([*args, "--json"], timeout=timeout)
    if rc != 0:
        if "json" in error.lower() and re.search(r"unrecognized|unknown|invalid option|unsupported", error, re.I):
            unsupported_scheduler_json.add(args[0])
        return None
    try:
        result = json.loads(out)
        if isinstance(result, dict) and not result.get("errors") and isinstance(result.get("jobs"), list):
            return result["jobs"]
    except ValueError:
        pass
    return None


def slurm_number(value):
    if isinstance(value, dict):
        value = value.get("number") if value.get("set") and not value.get("infinite") else None
    return value if type(value) is int and 0 <= value < 0xfffffffe else None


def slurm_duration(seconds):
    seconds = max(0, seconds)
    days, remaining = divmod(seconds, 86400)
    hours, remaining = divmod(remaining, 3600)
    minutes, seconds = divmod(remaining, 60)
    return (f"{days}-" if days else "") + f"{hours:02}:{minutes:02}:{seconds:02}"


def json_queue(jobs, owner):
    result = []
    seen = set()
    now = int(time.time())
    for job in jobs:
        job_id = slurm_number(job["job_id"])
        state = job["job_state"]
        user = job["user_name"]
        workdir = job["current_working_directory"]
        if not job_id or not isinstance(state, list) or not state or not isinstance(state[0], str):
            raise ValueError("Unexpected Slurm job identity or state")
        if slurm_number(job.get("het_job_id")):
            raise ValueError("Use CLI display IDs for heterogeneous jobs")
        if not isinstance(user, str) or not isinstance(workdir, str):
            raise ValueError("Unexpected Slurm user or working directory")
        if user != owner:
            continue
        display_id = str(job_id)
        array = slurm_number(job.get("array_job_id"))
        if array:
            tasks = job.get("array_task_string")
            task = slurm_number(job.get("array_task_id"))
            if isinstance(tasks, str) and re.fullmatch(r"[0-9,.%:-]+", tasks):
                display_id = f"{array}_[{tasks}]"
            elif task is not None:
                display_id = f"{array}_{task}"
            else:
                raise ValueError("Invalid Slurm array display ID")
        if display_id in seen:
            raise ValueError("Duplicate Slurm display ID")
        seen.add(display_id)
        start = slurm_number(job.get("start_time"))
        limit = slurm_number(job.get("time_limit"))
        result.append({
            "id": display_id, "name": job.get("name") or "job", "user": user, "state": state[0],
            "runtime": slurm_duration(now - start if start and state[0] != "PENDING" else 0),
            "timeLimit": slurm_duration(limit * 60) if limit is not None else "—",
            "node": job.get("nodes") or job.get("state_reason") or "—", "partition": job.get("partition") or "",
            "estimatedStart": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(start)) if start else "—",
            "recordKey": workdir_record_key(workdir),
            "tres": job.get("tres_alloc_str") or job.get("tres_req_str") or "",
            "nodeCount": slurm_number(job.get("node_count")) or 0,
        })
    return result


def query_squeue():
    user = getpass.getuser()
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*", user):
        return {"available": False, "jobs": []}
    command = ["squeue", "--local", "--user", user]
    structured = scheduler_json(command, timeout=4)
    if structured is not None:
        try:
            return {"available": True, "jobs": json_queue(structured, user)}
        except (KeyError, TypeError, ValueError, OverflowError, OSError):
            pass
    fmt = SLURM_SEPARATOR.join(("%i", "%u", "%T", "%M", "%l", "%D", "%R", "%P", "%S", "%Z", "%j"))
    rc, out, err = run_cmd([*command, "-h", "-o", fmt], timeout=5)
    if rc != 0:
        return {"available": False, "error": err, "jobs": []}
    jobs = []
    seen = set()
    for line in out.splitlines():
        parts = line.split(SLURM_SEPARATOR)
        if (len(parts) != 11 or parts[0] in seen
                or not re.fullmatch(r"[0-9]+(?:_(?:[0-9]+|\\[[0-9,.%:-]+\\])|[+][0-9]+)?", parts[0])
                or parts[1] != user or not re.fullmatch(r"[A-Z_]+", parts[2])
                or not parts[5].isdigit()):
            return {"available": False, "error": "Unexpected squeue output format", "jobs": []}
        seen.add(parts[0])
        jobs.append({
            "id": parts[0], "user": parts[1], "state": parts[2], "runtime": parts[3], "timeLimit": parts[4],
            "node": parts[6], "partition": parts[7], "estimatedStart": parts[8],
            "recordKey": workdir_record_key(parts[9]), "name": parts[10],
            "nodeCount": int(parts[5]),
        })
    return {"available": True, "jobs": jobs}


def write_job_json(path, record, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".record-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(record, output)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def read_job_json(path, private=False):
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(fd, "r", encoding="utf-8") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 256 * 1024:
            raise ValueError("Invalid job record file")
        if private and os.name == "posix":
            if info.st_uid != os.getuid() or info.st_mode & 0o022:
                raise ValueError("Job record is not owned and writable exclusively by this SSH user")
            if info.st_mode & 0o077:
                os.fchmod(source.fileno(), 0o600)
        record = json.load(source)
    record_id, _, key = path.stem.partition("-")
    if (not isinstance(record, dict) or record.get("id") != record_id
            or (key and job_record_key(record) != key)):
        raise ValueError("Invalid job record contents")
    return record


def job_record_key(record):
    key = record.get("recordKey")
    if isinstance(key, str) and re.fullmatch(r"[0-9a-f]{64}", key):
        return key
    log_path = record.get("logPath")
    if isinstance(log_path, str):
        return workdir_record_key(WORKSPACE_ROOT / Path(log_path).parent)
    return ""


def archive_job_record(path, category):
    if not path.exists():
        return
    read_job_json(path, private=True)
    archive = resolve_safe_path(f".hub/job-archive/{category}", internal=True)
    archive.mkdir(parents=True, exist_ok=True)
    fd, destination = tempfile.mkstemp(prefix=path.stem + "-", suffix=".json", dir=archive)
    os.close(fd)
    try:
        os.replace(path, destination)
    except OSError:
        Path(destination).unlink(missing_ok=True)
        raise


def job_summary(record):
    fields = {
        "name": f"Job #{record['id']}", "user": "", "partition": "—", "submittedAt": "—",
        "timeLimit": "—", "runtime": "00:00:00", "state": "UNKNOWN",
    }
    return {
        "id": record["id"],
        "recordKey": job_record_key(record),
        **{key: record[key] if isinstance(record.get(key), str) else fallback for key, fallback in fields.items()},
    }


def publish_job_summary(record, stem=None):
    stem = stem or record["id"]
    summary_path = resolve_safe_path(f".hub/job-summaries/{stem}.json", internal=True)
    write_job_json(summary_path, job_summary(record), 0o644)


def submit_sbatch(slurm_script: str, snap_id: str, record=None):
    array_job = bool(os.environ.get("SBATCH_ARRAY_INX"))
    for line in slurm_script.splitlines():
        line = line.lstrip()
        if line.startswith(("#SBATCH ", "#SBATCH" + chr(9))):
            try:
                options = shlex.split(line[7:], comments=True)
            except ValueError:
                return {"error": "A Slurm directive has invalid quoting."}
            if any(option.startswith("-M") or option.split("=", 1)[0] == "--clusters" for option in options):
                return {"error": "Submit jobs for other clusters from the terminal."}
            if any(option.startswith("-a") or option.split("=", 1)[0] == "--array" for option in options):
                array_job = True
        elif line and not line.startswith("#"):
            break
    snapshot = snapshot_path(snap_id)
    if not snapshot.is_dir():
        raise ValueError("Job snapshot is missing")
    info = snapshot.stat()
    if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise ValueError("Create a new private snapshot before submitting this job")
    preflight_hub("runs", "jobs", "job-summaries", "job-status")
    files = snapshot_plan(snapshot)
    runs = resolve_safe_path(".hub/runs", internal=True)
    runs.mkdir(parents=True, exist_ok=True)
    run_directory = Path(tempfile.mkdtemp(prefix=f"{snap_id}-", dir=runs))
    try:
        copy_snapshot_contents(snapshot, run_directory, files)
        logs = str(run_directory).replace("%", "%%") + "/slurm-%j.out"
        proc = subprocess.run(
            ["sbatch", "--parsable", "--export=ALL", f"--chdir={run_directory}", f"--output={logs}"],
            input=slurm_script,
            cwd=str(WORKSPACE_ROOT),
            env={
                **slurm_environment(),
                "GRIDHELM_SNAPSHOT": snap_id,
                "GRIDHELM_RUN_DIRECTORY": str(run_directory),
                "GRIDHELM_WORKSPACE": str(WORKSPACE_ROOT),
            },
            capture_output=True,
            text=True,
            timeout=15,
        )
    except subprocess.TimeoutExpired:
        return {"error": "Slurm submission timed out. Check the queue before retrying."}
    except (OSError, ValueError):
        shutil.rmtree(run_directory)
        raise
    if proc.returncode != 0:
        shutil.rmtree(run_directory)
        return {"error": proc.stderr.strip() or "sbatch failed"}
    job_id = proc.stdout.strip().split(";")[0]
    if not re.fullmatch(r"[0-9]{1,20}", job_id):
        return {"error": "Slurm returned an unexpected job ID. Check the queue before retrying."}
    record_key = workdir_record_key(run_directory)
    record_stem = job_id
    try:
        job = {
            **(record or {}),
            "id": job_id,
            "snapshotId": snap_id,
            "slurmScript": slurm_script,
            "executionVersion": 2,
            "recordKey": record_key,
            "arrayJob": array_job,
            "logPath": (run_directory / f"slurm-{job_id}.out").relative_to(WORKSPACE_ROOT).as_posix(),
        }
        job.pop("state", None)
        job.pop("runtime", None)
        try:
            record_path = resolve_safe_path(f".hub/jobs/{job_id}.json", internal=True)
            summary_path = resolve_safe_path(f".hub/job-summaries/{job_id}.json", internal=True)
            archive_job_record(record_path, "private")
            archive_job_record(summary_path, "summary")
        except (OSError, ValueError):
            record_stem = f"{job_id}-{record_key}"
            record_path = resolve_safe_path(f".hub/jobs/{record_stem}.json", internal=True)
        write_job_json(record_path, job, 0o600)
    except (OSError, ValueError):
        unrecorded_job_ids.add(job_id)
        return {"jobId": job_id, "recordKey": record_key, "warning": "Slurm accepted the job, but GridHelm could not record its metadata."}
    unrecorded_job_ids.discard(job_id)
    try:
        publish_job_summary(job, record_stem)
    except (OSError, ValueError):
        return {"jobId": job_id, "recordKey": record_key, "warning": "Slurm accepted the job, but GridHelm could not publish its team summary."}
    return {"jobId": job_id, "recordKey": record_key}


def private_job_record(job_id, expected_key):
    if not re.fullmatch(r"[0-9]{1,20}", job_id):
        raise ValueError("Invalid Slurm job ID")
    if job_id in unrecorded_job_ids:
        raise ValueError("GridHelm could not verify this job attempt")
    record_path = resolve_safe_path(f".hub/jobs/{job_id}.json", internal=True)
    if expected_key is not None:
        if not isinstance(expected_key, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_key):
            raise ValueError("Invalid Slurm job attempt")
        keyed_path = resolve_safe_path(f".hub/jobs/{job_id}-{expected_key}.json", internal=True)
        if keyed_path.exists():
            record_path = keyed_path
    elif any(record_path.parent.glob(f"{job_id}-*.json")):
        raise ValueError("This Slurm job ID refers to multiple attempts. Refresh the queue and try again.")
    record = read_job_json(record_path, private=True)
    if expected_key is not None and (not expected_key or job_record_key(record) != expected_key):
        raise ValueError("This Slurm job ID refers to a different attempt. Refresh the queue and try again.")
    return record


def resubmit_job(job_id, expected_key=None):
    record = private_job_record(job_id, expected_key)
    if record.get("executionVersion") != 2:
        raise ValueError("Submit a new job to create an isolated snapshot for this older job")
    record["submittedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return submit_sbatch(record["slurmScript"], record["snapshotId"], record)


def run_state_directory(create=False):
    owner = str(os.getuid()) if os.name == "posix" else hashlib.sha256(getpass.getuser().encode()).hexdigest()[:16]
    path = resolve_safe_path(f".hub/run-state/{owner}", internal=True)
    if create:
        preflight_hub("run-state")
        path.mkdir(mode=0o700, exist_ok=True)
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISDIR(info.st_mode) or (os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077)):
        raise ValueError("GridHelm run state must be stored in a directory accessible only to its owner")
    return path


def optional_run_json(path):
    try:
        return read_job_json(path, private=True)
    except FileNotFoundError:
        return {}


def terminal_evidence_path(directory, key):
    return resolve_safe_path((directory / "terminal" / f"{key}.json").relative_to(WORKSPACE_ROOT).as_posix(), internal=True)


def run_notes(directory, key):
    notes = optional_run_json(directory / f"{key}.json").get("notes", []) if directory else []
    return notes if isinstance(notes, list) else []


@contextmanager
def locked_run_state(lock_name="state.lock"):
    directory = run_state_directory(create=True)
    fd = os.open(directory / lock_name, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "rb+") as lock:
        if os.name == "posix":
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        yield directory


def write_run_state(job_id, expected_key, note=None, selected=None, change_best=False):
    if not isinstance(expected_key, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_key):
        raise ValueError("A verified Slurm job attempt is required")
    private_job_record(job_id, expected_key)
    if not change_best:
        limits = {"id": 128, "author": 128, "text": 4000, "timestamp": 128}
        if not isinstance(note, dict) or any(not isinstance(note.get(field), str) or not note[field].strip()
                                              or len(note[field]) > limit for field, limit in limits.items()):
            raise ValueError("Provide a valid note with at most 4,000 characters")
        note = {field: note[field] for field in limits}
    elif selected is not None and not isinstance(selected, bool):
        raise ValueError("The best-run selection must be a boolean")

    with locked_run_state() as directory:
        notes = run_notes(directory, expected_key)
        best_path = directory / "best.json"
        best = optional_run_json(best_path).get("recordKey")
        if change_best:
            selected = best != expected_key if selected is None else selected
            if selected:
                write_job_json(best_path, {"id": "best", "recordKey": expected_key}, 0o600)
                best = expected_key
            elif best == expected_key:
                best_path.unlink(missing_ok=True)
                best = None
        elif not any(existing.get("id") == note["id"] for existing in notes if isinstance(existing, dict)):
            notes = [note, *notes]
            stored = {"id": expected_key, "notes": notes}
            if len(notes) > 100 or len(json.dumps(stored).encode("utf-8")) > 256 * 1024:
                raise ValueError("This run has reached its note storage limit")
            write_job_json(directory / f"{expected_key}.json", stored, 0o600)
        return {"notes": notes, "isBest": best == expected_key}


def is_terminal_job_state(value):
    if not isinstance(value, str):
        return False
    state = value.split(" ", 1)[0].rstrip("+")
    return state in {
        "COMPLETED", "CANCELLED", "FAILED", "TIMEOUT", "NODE_FAIL", "OUT_OF_MEMORY",
        "BOOT_FAIL", "DEADLINE", "PREEMPTED",
    }


def prune_finished_runs(active_ids, live_keys, now=None):
    global last_retention_check
    now = int(time.time()) if now is None else now
    if now - last_retention_check < 3600:
        return
    last_retention_check = now
    owner_state = run_state_directory()
    if owner_state is None:
        return
    active_keys = set(value for value in live_keys.values() if isinstance(value, str))
    runs = resolve_safe_path(".hub/runs", internal=True)
    cutoff = now - RUN_RETENTION_SECONDS
    removed = 0
    for directory in runs.glob("snap-*"):
        key = workdir_record_key(directory)
        if not key or key in active_keys:
            continue
        try:
            info = directory.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_mtime > cutoff:
                continue
            if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
                continue
            status = read_job_json(terminal_evidence_path(owner_state, key), private=True)
            observed = status.get("observedAt")
            job_id = status.get("jobId")
            if (not isinstance(observed, int) or observed > cutoff or not isinstance(job_id, str)
                    or not re.fullmatch(r"[0-9]{1,20}", job_id) or job_id in active_ids
                    or not is_terminal_job_state(status.get("state")) or status["state"].startswith("PREEMPTED")):
                continue
            shutil.rmtree(directory)
            removed += 1
            if removed >= 20:
                break
        except (OSError, ValueError):
            pass


def job_history(active_ids, live_keys=None):
    jobs_dir = resolve_safe_path(".hub/jobs", internal=True)
    summary_dir = resolve_safe_path(".hub/job-summaries", internal=True)
    job_files = {}
    for directory in (jobs_dir, summary_dir):
        for file in directory.glob("*.json"):
            if not re.fullmatch(r"[0-9]{1,20}(?:-[0-9a-f]{64})?", file.stem):
                continue
            try:
                info = file.lstat()
                if not stat.S_ISREG(info.st_mode):
                    continue
            except OSError:
                continue
            job_id = file.stem.partition("-")[0]
            entries = job_files.setdefault(job_id, {})
            entries.setdefault(file.stem, info.st_mtime_ns)
    job_ids = set(job_files)
    records = {}
    own_records = set()
    active_ids = {job_id for job_id in active_ids if isinstance(job_id, str)}
    confirmed_live = isinstance(live_keys, dict)
    live_keys = live_keys if confirmed_live else {}
    recent = sorted(job_ids, key=int, reverse=True)[:50]
    selected_ids = set(recent) | (job_ids & active_ids)
    for job_id in sorted(selected_ids, key=int, reverse=True):
        if job_id in unrecorded_job_ids:
            continue
        files = job_files[job_id]
        if job_id in active_ids:
            key = live_keys.get(job_id)
            if not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{64}", key):
                continue
            keyed_stem = f"{job_id}-{key}"
            stem = keyed_stem if keyed_stem in files else job_id
        else:
            stem = max(files, key=lambda name: (files[name], name))
        filename = f"{stem}.json"
        try:
            record_path = resolve_safe_path(f".hub/jobs/{filename}", internal=True)
            records[job_id] = read_job_json(record_path, private=True)
            own_records.add(job_id)
            if records[job_id].get("executionVersion") != 2:
                try:
                    snapshot = snapshot_path(records[job_id]["snapshotId"])
                    mode = snapshot.stat()
                    if os.name == "posix" and mode.st_uid == os.getuid() and mode.st_mode & 0o077:
                        snapshot.chmod(mode.st_mode & 0o700)
                    summary_path = resolve_safe_path(f".hub/job-summaries/{filename}", internal=True)
                    if not summary_path.exists():
                        publish_job_summary(records[job_id], stem)
                except (KeyError, OSError, TypeError, ValueError):
                    pass
        except (OSError, ValueError):
            try:
                summary_path = resolve_safe_path(f".hub/job-summaries/{filename}", internal=True)
                records[job_id] = {**job_summary(read_job_json(summary_path)), "shared": True}
            except (OSError, ValueError):
                pass

    for job_id, job in list(records.items()):
        key = job_record_key(job)
        if job_id in active_ids and (not key or live_keys.get(job_id) != key):
            del records[job_id]
            continue
        job["recordKey"] = key
        if key:
            try:
                status_path = resolve_safe_path(f".hub/job-status/{key}.json", internal=True)
                status = read_job_json(status_path)
                if is_terminal_job_state(status.get("state")):
                    job["state"], job["runtime"] = status["state"], status.get("runtime", "")
            except (OSError, ValueError):
                pass

    missing = [job_id for job_id, job in records.items() if job_id not in active_ids and job["recordKey"] and not is_terminal_job_state(job.get("state"))]
    if missing:
        try:
            accounting = scheduler_accounting(missing)
            if accounting:
                for job_id in missing:
                    job = records[job_id]
                    key = job["recordKey"]
                    if (job_id, key) not in accounting:
                        continue
                    job["state"], job["runtime"] = accounting[(job_id, key)]
                    if job_id in own_records and is_terminal_job_state(job["state"]):
                        try:
                            status_path = resolve_safe_path(f".hub/job-status/{key}.json", internal=True)
                            evidence = {
                                "id": key, "jobId": job_id, "state": job["state"], "runtime": job["runtime"],
                                "observedAt": int(time.time()),
                            }
                            owner_state = run_state_directory(create=True)
                            write_job_json(terminal_evidence_path(owner_state, key), evidence, 0o600)
                            write_job_json(status_path, evidence, 0o644)
                        except (OSError, ValueError):
                            pass
        except (OSError, subprocess.TimeoutExpired):
            pass
    try:
        preferences = run_state_directory()
        best = optional_run_json(preferences / "best.json").get("recordKey") if preferences else None
        for job_id in own_records & records.keys():
            key = records[job_id]["recordKey"]
            if key:
                records[job_id]["notes"] = run_notes(preferences, key)
                records[job_id]["isBest"] = key == best
    except (OSError, ValueError):
        pass
    if confirmed_live:
        try:
            prune_finished_runs(active_ids, live_keys)
        except (OSError, ValueError):
            pass
    return {"records": list(records.values())}


def scheduler_accounting(job_ids):
    command = ["sacct", "--local", "--duplicates", "-X", "-S", "now-7days", "-u", getpass.getuser(), "-j", ",".join(job_ids)]
    jobs = scheduler_json(command, timeout=4)
    if jobs is not None:
        try:
            accounting = {}
            for job in jobs:
                job_id = slurm_number(job["job_id"])
                state = job["state"]["current"]
                workdir = job["working_directory"]
                if (not job_id or not isinstance(state, list) or not state
                        or not isinstance(state[0], str) or not isinstance(workdir, str)):
                    raise ValueError("Unexpected Slurm accounting record")
                key = workdir_record_key(workdir)
                if key:
                    elapsed = slurm_number(job["time"]["elapsed"])
                    accounting[(str(job_id), key)] = (state[0], slurm_duration(elapsed) if elapsed is not None else "")
            return accounting
        except (KeyError, TypeError, ValueError):
            pass
    rc, out, _ = run_cmd([*command, "-n", "-P", "-o", "JobIDRaw,State,Elapsed,WorkDir"], timeout=5)
    if rc != 0:
        return {}
    accounting = {}
    for line in out.splitlines():
        fields = line.split("|")
        if len(fields) != 4 or not re.fullmatch(r"[0-9]+", fields[0]) or not fields[1]:
            return {}
        key = workdir_record_key(fields[3])
        if key:
            accounting[(fields[0], key)] = (fields[1], fields[2])
    return accounting


def cancel_job(job_id: str, expected_key=None):
    if not re.fullmatch(r"[0-9]+(?:_[0-9]+)?", job_id):
        raise ValueError("Invalid Slurm job ID")
    if expected_key is not None:
        rc, workdir, err = run_cmd(["squeue", "--local", "-h", "-j", job_id, "-o", "%Z"])
        if rc or not expected_key or workdir_record_key(workdir) != expected_key:
            return {"ok": False, "error": err or "This Slurm job ID refers to a different attempt. Refresh the queue and try again."}
    rc, _, err = run_cmd(["scancel", "--", job_id])
    return {"ok": rc == 0, "error": err if rc != 0 else None}


def query_nvidia_smi():
    fields = "index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit"
    rc, out, _ = run_cmd(["nvidia-smi", f"--query-gpu={fields}", "--format=csv,noheader,nounits"])
    if rc != 0:
        return {"gpus": []}
    def safe_num(value, default=0.0):
        try:
            return float(value)
        except (ValueError, TypeError):
            return default
    gpus = []
    for line in out.splitlines():
        cols = [c.strip() for c in line.split(",")]
        if len(cols) >= 8:
            try:
                gpu_idx = int(cols[0])
            except ValueError:
                continue
            gpus.append({
                "index": gpu_idx,
                "model": cols[1] or "NVIDIA GPU",
                "utilizationPct": safe_num(cols[2]),
                "memoryUsedGb": round(safe_num(cols[3]) / 1024.0, 1),
                "memoryTotalGb": round(safe_num(cols[4]) / 1024.0, 1),
                "tempC": int(safe_num(cols[5])),
                "powerW": int(safe_num(cols[6])),
                "maxPowerW": int(safe_num(cols[7], 300.0)),
            })
    return {"gpus": gpus}


_SECRET_KV_RE = re.compile(
    r'(?<![\\w-])(["\\x27]?(?:[\\w-]{0,80}(?:TOKEN|PASSWORD|PASSWD|SECRET|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|DATABASE[_-]?URL|CONNECTION[_-]?STRING|COOKIE)[\\w-]{0,80}|AUTHORIZATION)["\\x27]?[ \\t]*[:=][ \\t]*)(?:"(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])*"?|\\x27(?:\\\\[^\\r\\n]|[^\\x27\\\\\\r\\n])*\\x27?|(?:Bearer|Basic)[ \\t]+\\S+|[^\\s,;]+)',
    re.IGNORECASE,
)
_SECRET_TOKEN_RE = re.compile(
    r"\\b(?:hf_[a-z0-9]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[a-z0-9]{16,}|sk-(?:proj-|ant-)?[a-zA-Z0-9_-]{20,}|(?:sk|rk)_live_[a-zA-Z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{10,}|eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,})\\b"
)
_SECRET_URL_RE = re.compile(
    r"\\b((?:https?|postgres(?:ql)?|mysql|mongodb(?:\\+srv)?|redis|amqp)://[^:@\\s/]+):[^@\\s/]+@",
    re.IGNORECASE,
)


def redact_log_line(line: str) -> str:
    line = _SECRET_KV_RE.sub(r"\\1[redacted]", line)
    line = _SECRET_URL_RE.sub(r"\\1:[redacted]@", line)
    line = _SECRET_TOKEN_RE.sub("[redacted]", line)
    return line


def tail_log(log_path: str, lines: int = 80):
    target = resolve_safe_path(log_path, internal=True)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(target, flags)
    except OSError:
        return {"lines": []}
    with os.fdopen(fd, "rb") as log:
        if not stat.S_ISREG(os.fstat(log.fileno()).st_mode):
            return {"lines": []}
        end = log.seek(0, os.SEEK_END)
        log.seek(max(0, end - 65536))
        content = log.read(65536).decode("utf-8", errors="replace").splitlines()
    return {"lines": content[-min(200, max(1, lines)):]}


def read_job_log(log_path, cursor, final=False):
    target = resolve_safe_path(log_path, internal=True)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(target, flags)
    except OSError:
        return {"lines": [], "appendedLines": [], "cursor": None, "hasMore": False}
    limit = 65536
    newline = bytes([10])
    with os.fdopen(fd, "rb") as log:
        info = os.fstat(log.fileno())
        if not stat.S_ISREG(info.st_mode):
            return {"lines": [], "appendedLines": [], "cursor": None, "hasMore": False}
        identity = f"{info.st_dev}:{info.st_ino}"
        end = info.st_size
        tail_start = max(0, end - limit)
        log.seek(tail_start)
        tail_raw = log.read(limit)
        tail_starts_midline = False
        if tail_start:
            log.seek(tail_start - 1)
            tail_starts_midline = log.read(1) != newline
        data = tail_raw
        if tail_starts_midline:
            _, boundary, remainder = data.partition(newline)
            data = remainder if boundary else data.rpartition(bytes([13]))[2] if bytes([13]) in data else b""
        lines = data.decode("utf-8", errors="replace").split(chr(10))
        if lines and not lines[-1]:
            lines.pop()
        lines = [redact_log_line(l) for l in lines[-200:]]

        offset = cursor.get("offset") if isinstance(cursor, dict) and cursor.get("file") == identity else None
        if isinstance(offset, int) and 0 <= offset <= end:
            discard = cursor.get("discard") is True
            log.seek(offset)
            chunk = log.read(min(limit, end - offset))
        else:
            offset = tail_start
            discard = tail_starts_midline
            chunk = tail_raw

    consumed = 0
    appended = []
    if discard:
        boundary = chunk.find(newline)
        consumed = len(chunk) if boundary < 0 else boundary + 1
        discard = boundary < 0
        chunk = chunk[consumed:]
    boundary = chunk.rfind(newline)
    if final and chunk and offset + consumed + len(chunk) == end:
        consumed += len(chunk)
        appended = [redact_log_line(l) for l in chunk.rstrip(newline).decode("utf-8", errors="replace").split(chr(10))]
    elif boundary >= 0:
        consumed += boundary + 1
        appended = [redact_log_line(l) for l in chunk[:boundary].decode("utf-8", errors="replace").split(chr(10))]
    elif len(chunk) == limit:
        consumed += len(chunk)
        discard = True
    return {
        "lines": lines,
        "appendedLines": appended,
        "cursor": {"file": identity, "offset": offset + consumed, "discard": discard},
        "hasMore": offset + consumed < end,
    }


def update_presence(user: str, panel: str, target: str):
    preflight_hub()
    safe_user = "".join(c for c in str(user) if c.isalnum() or c in "_.-")[:64]
    presence_file = resolve_safe_path(f".hub/presence_{safe_user}.json", internal=True)
    payload = json.dumps({
        "id": safe_user.lower(),
        "name": str(user)[:64],
        "role": "Cluster Researcher",
        "worktree": str(WORKSPACE_ROOT),
        "updatedAtMs": int(time.time() * 1000),
        "currentPanel": str(panel)[:32],
        "viewingTarget": str(target)[:256],
    })
    fd, tmp_path = tempfile.mkstemp(prefix=".presence-", dir=presence_file.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp_path, presence_file)
    except Exception:
        Path(tmp_path).unlink(missing_ok=True)
        raise
    return {"ok": True}


def read_hub_state():
    hub = resolve_safe_path(".hub", internal=True)
    team = []
    for pf in hub.glob("presence_*.json"):
        try:
            if not pf.is_symlink() and pf.is_file() and pf.stat().st_size < 16384:
                team.append(json.loads(pf.read_text(encoding="utf-8")))
        except Exception:
            pass
    activities = []
    act_file = ".hub/activity.jsonl"
    for line in tail_log(act_file, 40)["lines"]:
        try:
            activities.append(json.loads(line))
        except ValueError:
            pass
    activities.reverse()
    return {"team": team, "activities": activities}


def git_push_target():
    rc, source, _ = run_cmd(["git", "symbolic-ref", "--quiet", "HEAD"])
    if rc or not source.startswith("refs/heads/"):
        raise ValueError("Check out a branch before pushing.")
    rc, tracking, _ = run_cmd(["git", "for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(push:remotename)", "--", source])
    fields = tracking.split(chr(0))
    if rc or len(fields) != 3 or not fields[0] or fields[0] == "." or not fields[1].startswith("refs/heads/"):
        raise ValueError("Set an upstream remote branch in Git before pushing.")
    remote, destination, push_remote = fields
    if push_remote and push_remote != remote:
        raise ValueError("This branch uses a separate push remote. Push it from a terminal.")
    rc, remotes, _ = run_cmd(["git", "remote"])
    if rc or remote not in remotes.splitlines():
        raise ValueError("The configured upstream remote is unavailable.")
    rc, endpoints, _ = run_cmd(["git", "remote", "get-url", "--push", "--all", "--", remote], trim=False)
    urls = [url for url in endpoints.split("\\n") if url]
    if rc or len(urls) != 1:
        raise ValueError("GridHelm requires a remote with one push URL.")
    endpoint_id = hashlib.sha256(urls[0].encode("utf-8", errors="surrogateescape")).hexdigest()
    return {"source": source, "remote": remote, "destination": destination, "endpointId": endpoint_id}


def handle_request(req):
    method = req.get("method")
    params = req.get("params", {})
    if method == "ping":
        rc_sq, slurm_ver, _ = run_cmd(["squeue", "--version"])
        return {
            "ok": True,
            "protocolVersion": ${CLUSTER_AGENT_PROTOCOL},
            "windowsWorkspace": os.name == "nt",
            "pid": os.getpid(),
            "ramMb": get_rss_mb(),
            "cwd": str(WORKSPACE_ROOT),
            "slurmAvailable": rc_sq == 0,
            "slurmVersion": slurm_ver if rc_sq == 0 else "not installed",
        }
    if method == "ls":
        return {"entries": list_folder(params.get("path", "."))}
    if method == "read_file":
        return read_file(params["path"])
    if method == "write_file":
        return write_file(params["path"], params["content"], params.get("expectedMtimeMs"), params.get("createOnly", False))
    if method in {"write_branch_file", "sync_branch_file"}:
        sync = method == "sync_branch_file" or params.get("sync") is True
        current = current_branch()
        if current is None or current != params.get("expectedBranch"):
            return {"branchChanged": True, "syncPaused": sync,
                    "error": "The branch no longer matches this edit. Switch back to the original branch before saving."}
        return write_file(params["path"], params["content"], params.get("expectedMtimeMs"), sync=sync, expected_branch=current)
    if method == "git_overview":
        return git_overview()
    if method == "git_commit_branch":
        try:
            return commit_reviewed_paths(params["message"], params.get("paths"), params.get("expectedBranch"))
        except subprocess.TimeoutExpired:
            return {"ok": False, "interrupted": True}
    if method == "resolve_conflict":
        return resolve_conflict(params["path"], params["resolution"])
    if method == "git_checkout":
        branch = str(params.get("branch") or "")
        if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._/-]*", branch) or ".." in branch or branch.endswith("/") or branch.endswith(".lock"):
            return {"ok": False, "error": "Invalid branch name"}
        args = ["git", "switch"]
        if params.get("create"):
            args.append("-c")
        args.append(branch)
        rc, _, _ = run_cmd(args)
        return {"ok": rc == 0}
    if method == "git_pull":
        try:
            rc, _, _ = run_cmd(["git", "pull", "--rebase"], timeout=20)
        except subprocess.TimeoutExpired:
            return {"ok": False, "interrupted": True}
        return {"ok": rc == 0}
    if method == "git_push_target":
        return {"target": git_push_target()}
    if method == "git_push_branch":
        target = git_push_target()
        if params.get("target") != target:
            return {"ok": False, "destinationChanged": True}
        refspec = target["source"] + ":" + target["destination"]
        try:
            rc, _, _ = run_cmd(["git", "push", "--no-mirror", "--no-follow-tags", "--recurse-submodules=no", "--", target["remote"], refspec], timeout=20)
        except subprocess.TimeoutExpired:
            return {"ok": False, "interrupted": True}
        return {"ok": rc == 0}
    if method == "create_snapshot":
        return create_snapshot(params["snapId"], params["entrypoint"])
    if method == "squeue":
        return query_squeue()
    if method == "job_history":
        return job_history(params.get("activeIds", []), params.get("liveKeys"))
    if method == "sbatch":
        return submit_sbatch(params["script"], params["snapId"], params.get("record"))
    if method == "resubmit_job":
        return resubmit_job(params["jobId"], params.get("recordKey"))
    if method == "run_note":
        return write_run_state(params["jobId"], params.get("recordKey"), note=params.get("note"))
    if method == "run_best":
        return write_run_state(params["jobId"], params.get("recordKey"), selected=params.get("selected"), change_best=True)
    if method == "scancel":
        return cancel_job(params["jobId"], params.get("recordKey"))
    if method == "tail_log":
        job_id = params["jobId"]
        record = private_job_record(job_id, params.get("recordKey"))
        log_path = record.get("logPath") or f".hub/logs/slurm-{job_id}.out"
        parts = Path(log_path).parts
        if not parts or parts[0].lower() != ".hub":
            raise ValueError("Invalid job log path")
        return read_job_log(log_path, params.get("cursor"), final=params.get("final") is True)
    if method == "nvidia_smi":
        return query_nvidia_smi()
    if method == "presence":
        return update_presence(params["user"], params["panel"], params["target"])
    if method == "hub_state":
        return read_hub_state()
    return {"error": f"Unknown method: {method}"}


def main():
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        req_id = None
        try:
            req = json.loads(raw)
            req_id = req.get("id")
            result = handle_request(req)
            sys.stdout.write(json.dumps({"id": req_id, "result": result}) + "\\n")
        except Exception as exc:
            message = str(exc).replace(str(WORKSPACE_ROOT), "<workspace>")
            sys.stdout.write(json.dumps({"id": req_id, "error": message}) + "\\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
`;
