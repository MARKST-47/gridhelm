import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isLocalRequest, resolveLocalWorkspaceRoot, resolveWorkspacePath } from '../workspaceSecurity.ts';
import { makeSlurmScript, parseJobRequest } from '../slurm.ts';
import { CLUSTER_AGENT_PY } from '../src/data/agentScript.ts';

test('browser requests must address the local app from its own origin', () => {
  assert.equal(isLocalRequest('localhost:3000', 'http://localhost:3000', 'same-origin', 3000), true);
  assert.equal(isLocalRequest('127.0.0.1:3000', undefined, undefined, 3000), true);
  assert.equal(isLocalRequest('other.test:3000', undefined, undefined, 3000), false);
  assert.equal(isLocalRequest('localhost:3000', 'http://other.test', 'cross-site', 3000), false);
  for (const port of [1, 3000, 8080, 65535]) {
    for (const address of ['localhost', '127.0.0.1']) {
      const host = `${address}:${port}`;
      const origin = `http://${host}`;
      for (const fetchSite of [undefined, 'same-origin', 'none']) {
        assert.equal(isLocalRequest(host, origin, fetchSite, port), true, `${host} ${fetchSite}`);
      }
      const otherPort = port === 65535 ? 65534 : port + 1;
      for (const otherOrigin of [`https://${host}`, `${origin}/`, `http://${address}:${otherPort}`]) {
        assert.equal(isLocalRequest(host, otherOrigin, 'same-origin', port), false, otherOrigin);
      }
      for (const fetchSite of ['cross-site', 'same-site']) {
        assert.equal(isLocalRequest(host, origin, fetchSite, port), false, `${host} ${fetchSite}`);
      }
    }
  }
});

test('workspace paths support new files and keep internal metadata private', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(workspace, 'linked'), 'junction');
  assert.equal(resolveWorkspacePath(workspace, 'new/file.py'), path.join(fs.realpathSync.native(workspace), 'new', 'file.py'));
  assert.throws(() => resolveWorkspacePath(workspace, 'linked/file.py'));
  assert.throws(() => resolveWorkspacePath(workspace, '.git/config'));
  assert.equal(resolveLocalWorkspaceRoot(path.join(workspace, 'linked', 'new', 'project')),
    path.join(fs.realpathSync.native(outside), 'new', 'project'));
  for (const depth of [0, 1, 4]) {
    const parents = Array.from({ length: depth }, (_, index) => `part-${index}`);
    const relative = [...parents, 'café.py'];
    for (const separator of ['/', '\\']) {
      assert.equal(resolveWorkspacePath(workspace, relative.join(separator)),
        path.join(fs.realpathSync.native(workspace), ...relative));
      for (const metadata of ['.git', '.GIT', '.Hub', '.hub']) {
        assert.throws(() => resolveWorkspacePath(workspace, [...parents, metadata, 'config'].join(separator)),
          /metadata is private/);
      }
    }
    assert.equal(resolveLocalWorkspaceRoot(path.join(workspace, 'linked', ...parents)),
      path.join(fs.realpathSync.native(outside), ...parents));
    assert.throws(() => resolveWorkspacePath(workspace, ['linked', ...relative].join('/')), /symbolic links/);
  }
});

test('default Slurm script runs from the isolated job directory', () => {
  const job = parseJobRequest({
    name: 'training', script: 'src/train.py', partition: 'gpu-a100', gpus: 2, memoryGb: 64, timeLimit: '04:00:00',
  });
  const script = makeSlurmScript(job, 'snap-1234567890abcdef');
  assert.match(script, /cd -- "\$\{GRIDHELM_RUN_DIRECTORY:\?[^}]+\}"/);
  assert.match(script, /export GRIDHELM_SNAPSHOT='snap-1234567890abcdef'/);
  assert.match(script, /torchrun --nproc_per_node=2 -- 'src\/train.py'/);
  assert.doesNotMatch(script, /auto-freeze/);
});

test('the Python agent isolates each Slurm attempt and retains terminal accounting', () => {
  const testCode = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'import tempfile',
    'from unittest.mock import patch',
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    '    (WORKSPACE_ROOT / "train.py").write_text("print(1)")',
    '    (WORKSPACE_ROOT / ".env").write_text("CONFIG=local")',
    '    snap_id = "snap-1234567890abcdef"',
    '    manifest = create_snapshot(snap_id, "train.py")',
    '    frozen = Path(manifest["snapshotPath"])',
    '    (WORKSPACE_ROOT / "train.py").write_text("print(2)")',
    '    assert (frozen / "train.py").read_text() == "print(1)"',
    '    assert not (frozen / ".env").exists()',
    '    if os.name != "nt": assert frozen.stat().st_mode & 0o777 == 0o700',
    '    result = subprocess.CompletedProcess(["sbatch"], 0, "123;cluster", "")',
    '    with patch.object(subprocess, "run", return_value=result) as sbatch:',
    '        job = {"name": "test", "script": "train.py", "snapshot": {"diffPreview": "private diff"}}',
    '        assert submit_sbatch("#!/bin/bash", snap_id, job)["jobId"] == "123"',
    '        assert sbatch.call_args.kwargs["env"]["GRIDHELM_SNAPSHOT"] == snap_id',
    '        run_dir = Path(sbatch.call_args.kwargs["env"]["GRIDHELM_RUN_DIRECTORY"])',
    '        assert f"--chdir={run_dir}" in sbatch.call_args.args[0]',
    '        (run_dir / "train.py").write_text("print(3)")',
    '        assert (frozen / "train.py").read_text() == "print(1)"',
    '    if os.name != "nt": assert (WORKSPACE_ROOT / ".hub/jobs/123.json").stat().st_mode & 0o777 == 0o600',
    '    summary = json.loads((WORKSPACE_ROOT / ".hub/job-summaries/123.json").read_text())',
    '    assert summary["name"] == "test"',
    '    assert all(key not in summary for key in ("script", "slurmScript", "snapshot", "snapshotId"))',
    '    outcome = (0, f"123|COMPLETED|00:00:02|{run_dir}", "")',
    '    with patch("__main__.run_cmd", return_value=outcome):',
    '        record = job_history([])["records"][0]',
    '        assert record["snapshotId"] == snap_id and record["state"] == "COMPLETED"',
    '    with patch("__main__.run_cmd", return_value=(1, "", "accounting unavailable")):',
    '        assert job_history([])["records"][0]["state"] == "COMPLETED"',
    '    (run_dir / "slurm-123.out").write_text("Epoch 1/1")',
    '    assert handle_request({"method": "tail_log", "params": {"jobId": "123"}})["lines"] == ["Epoch 1/1"]',
    '    retry = subprocess.CompletedProcess(["sbatch"], 0, "124;cluster", "")',
    '    with patch.object(subprocess, "run", return_value=retry) as sbatch:',
    '        assert resubmit_job("123")["jobId"] == "124"',
    '        retry_dir = Path(sbatch.call_args.kwargs["env"]["GRIDHELM_RUN_DIRECTORY"])',
    '        assert retry_dir != run_dir and (retry_dir / "train.py").read_text() == "print(1)"',
    '        assert sbatch.call_args.kwargs["input"] == "#!/bin/bash"',
    '    new_record = json.loads((WORKSPACE_ROOT / ".hub/jobs/124.json").read_text())',
    '    assert "state" not in new_record and "runtime" not in new_record',
    '    reused = subprocess.CompletedProcess(["sbatch"], 0, "123;cluster", "")',
    '    with patch.object(subprocess, "run", return_value=reused) as sbatch:',
    '        accepted = submit_sbatch("#!/bin/bash", snap_id, {"name": "new attempt"})',
    '        assert accepted["jobId"] == "123" and "warning" not in accepted',
    '        new_dir = Path(sbatch.call_args.kwargs["env"]["GRIDHELM_RUN_DIRECTORY"])',
    '    with patch("__main__.run_cmd", return_value=outcome):',
    '        replacement = next(item for item in job_history([])["records"] if item["id"] == "123")',
    '        assert replacement["name"] == "new attempt" and "state" not in replacement',
    '        assert replacement["recordKey"] == accepted["recordKey"]',
    '    archived = list((WORKSPACE_ROOT / ".hub/job-archive/private").glob("123-*.json"))',
    '    assert len(archived) == 1 and json.loads(archived[0].read_text())["name"] == "test"',
    '    old_key = json.loads(archived[0].read_text())["recordKey"]',
    '    status = json.loads((WORKSPACE_ROOT / ".hub/job-status" / f"{old_key}.json").read_text())',
    '    assert status["state"] == "COMPLETED"',
    '    mismatched = (0, SLURM_SEPARATOR.join(["123", getpass.getuser(), "RUNNING", "0:01", "1:00", "1", "node", "debug", "now", str(run_dir), "external|research"]), "")',
    '    with patch("__main__.run_cmd", return_value=mismatched):',
    '        live = query_squeue()["jobs"][0]',
    '        assert live["name"] == "external|research" and live["state"] == "RUNNING"',
    '        assert live["recordKey"] != accepted["recordKey"]',
    '        assert all(item["id"] != "123" for item in job_history(["123"], {"123": live["recordKey"]})["records"])',
    '    assert new_dir != run_dir',
    '    for method in ("tail_log", "resubmit_job"):',
    '        try:',
    '            handle_request({"method": method, "params": {"jobId": "123", "recordKey": old_key}})',
    '        except ValueError as error:',
    '            assert "different attempt" in str(error)',
    '        else:',
    '            raise AssertionError("Stale job identity was accepted")',
    '    original = (WORKSPACE_ROOT / ".hub/jobs/123.json").read_bytes()',
    '    with patch.object(subprocess, "run", return_value=reused), patch("__main__.archive_job_record", side_effect=ValueError("owned by another SSH user")):',
    '        peer_reuse = submit_sbatch("#!/bin/bash", snap_id, {"name": "new owner attempt"})',
    '        assert "warning" not in peer_reuse',
    '    peer_key = peer_reuse["recordKey"]',
    '    assert (WORKSPACE_ROOT / ".hub/jobs/123.json").read_bytes() == original',
    '    assert (WORKSPACE_ROOT / f".hub/job-summaries/123-{peer_key}.json").exists()',
    '    assert private_job_record("123", peer_key)["name"] == "new owner attempt"',
    '    with patch("__main__.run_cmd", return_value=(1, "", "accounting unavailable")):',
    '        assert next(r for r in job_history(["123"], {"123": peer_key})["records"] if r["id"] == "123")["name"] == "new owner attempt"',
    '        assert next(r for r in job_history([])["records"] if r["id"] == "123")["name"] == "new owner attempt"',
    '    with patch.object(subprocess, "run", return_value=reused), patch("__main__.write_job_json", side_effect=OSError("unavailable")):',
    '        unrecorded = submit_sbatch("#!/bin/bash", snap_id, {"name": "unrecorded attempt"})',
    '        assert unrecorded["jobId"] == "123" and "warning" in unrecorded',
    '    with patch("__main__.run_cmd", return_value=(1, "", "accounting unavailable")):',
    '        assert all(item["id"] != "123" for item in job_history([])["records"])',
    '    for job_id in ("1", "123", "123_0", "123_99"):',
    '        for same_attempt in (True, False):',
    '            live_dir = new_dir if same_attempt else run_dir',
    '            with patch("__main__.run_cmd", side_effect=[(0, str(live_dir), ""), (0, "", "")]) as scheduler:',
    '                assert cancel_job(job_id, accepted["recordKey"])["ok"] is same_attempt, job_id',
    '                assert scheduler.call_count == (2 if same_attempt else 1), job_id',
    '                if same_attempt: assert scheduler.call_args.args[0] == ["scancel", "--", job_id]',
  ].join('\n');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-'], { input: testCode, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('Slurm JSON preserves job identity and malformed legacy output leaves the queue unavailable', () => {
  const testCode = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'from unittest.mock import patch',
    'user = getpass.getuser()',
    'workdir = str(WORKSPACE_ROOT / ".hub/runs/snap-1234567890abcdef-attempt")',
    'live = {"job_id": 123, "name": "train|research", "user_name": user, "job_state": ["RUNNING"], "current_working_directory": workdir}',
    'record = {"job_id": 123, "state": {"current": ["COMPLETED"]}, "working_directory": workdir, "time": {"elapsed": 62}}',
    'with patch("__main__.run_cmd") as cli:',
    '    cli.return_value = (0, json.dumps({"jobs": [live], "errors": []}), "")',
    '    job = query_squeue()["jobs"][0]',
    '    assert job["name"] == "train|research" and job["state"] == "RUNNING"',
    '    assert job["recordKey"] == workdir_record_key(workdir)',
    '    assert cli.call_args.args[0][-1] == "--json"',
    '    live.update(array_job_id=123, array_task_id={"set": True, "number": 0}, tres_alloc_str="gres/gpu:a100=4,mem=64G")',
    '    cli.return_value = (0, json.dumps({"jobs": [live]}), "")',
    '    task = query_squeue()["jobs"][0]',
    '    assert task["id"] == "123_0" and "a100=4" in task["tres"]',
    '    for array_id in (1, 123, 123456):',
    '        for task_id in (0, 1, 30):',
    '            item = {**live, "array_job_id": array_id, "array_task_id": {"set": True, "number": task_id}}',
    '            cli.return_value = (0, json.dumps({"jobs": [item]}), "")',
    '            result = query_squeue()["jobs"][0]',
    '            assert result["id"] == f"{array_id}_{task_id}" and result["recordKey"] == job["recordKey"], item',
    '    cli.return_value = (0, json.dumps({"jobs": [record], "errors": []}), "")',
    '    assert scheduler_accounting(["123"])[("123", job["recordKey"])] == ("COMPLETED", "00:01:02")',
    '    legacy_array = SLURM_SEPARATOR.join(["123_[1,3,...]", user, "PENDING", "0:00", "1:00", "1", "Priority", "debug", "now", workdir, "array|train"])',
    '    cli.side_effect = [(1, "", "unknown option --json"), (0, legacy_array, ""), (0, "server banner or malformed row", "")]',
    '    assert query_squeue()["jobs"][0]["id"] == "123_[1,3,...]"',
    '    assert query_squeue()["available"] is False',
    '    assert "--json" not in cli.call_args.args[0]',
    '    for directive in ("--clusters=elsewhere", "--clusters elsewhere", "-M elsewhere", "-Melsewhere"):',
    '        assert "other clusters" in submit_sbatch("#!/bin/sh\\n#SBATCH " + directive + "\\n", "unused")["error"], directive',
    'for tool, prefix in (("squeue", "SQUEUE_"), ("sacct", "SACCT_"), ("scancel", "SCANCEL_")):',
    '    for suffix in ("FORMAT", "CLUSTERS", "STATE"):',
    '        unwanted = {prefix + suffix: "custom", "SLURM_CLUSTERS": "external", "SLURM_TIME_FORMAT": "custom"}',
    '        with patch.dict(os.environ, {**unwanted, "SBATCH_ACCOUNT": "research"}), patch.object(subprocess, "run") as command:',
    '            run_cmd([tool])',
    '            passed = command.call_args.kwargs["env"]',
    '            assert not unwanted.keys() & passed.keys() and passed["SBATCH_ACCOUNT"] == "research", (tool, suffix)',
  ].join('\n');
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], { input: testCode, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('active Slurm records survive the recent-history limit', () => {
  const testCode = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'import tempfile',
    'from unittest.mock import patch',
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    '    jobs_dir = WORKSPACE_ROOT / ".hub/jobs"',
    '    for job_id in range(1, 62):',
    '        key = f"{job_id:064x}"',
    '        write_job_json(jobs_dir / f"{job_id}.json", {"id": str(job_id), "recordKey": key, "state": "RUNNING", "executionVersion": 2}, 0o600)',
    '    recent = set(range(12, 62))',
    '    with patch("__main__.run_cmd", return_value=(1, "", "accounting unavailable")):',
    '        for active in (set(), {1}, {1, 11, 12, 61}, {1, 2, 60, 99}):',
    '            live = {str(job_id): f"{job_id:064x}" for job_id in active}',
    '            actual = {int(record["id"]) for record in job_history(list(live), live)["records"]}',
    '            assert actual == recent | (active & set(range(1, 62))), active',
    '            stale = dict.fromkeys(live, "0" * 64)',
    '            actual = {int(record["id"]) for record in job_history(list(live), stale)["records"]}',
    '            assert actual == recent - active, active',
  ].join('\n');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-'], { input: testCode, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('remote snapshots honor Git ignores and reject storage limits before copying or submitting', () => {
  const testCode = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'import tempfile',
    'from unittest.mock import patch',
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    '    assert run_cmd(["git", "init"])[0] == 0',
    '    (WORKSPACE_ROOT / ".gitignore").write_text("ignored.bin")',
    '    (WORKSPACE_ROOT / "ignored.bin").write_text("not project code")',
    '    (WORKSPACE_ROOT / "tracked.py").write_text("tracked")',
    '    assert run_cmd(["git", "add", "--", "tracked.py"])[0] == 0',
    '    (WORKSPACE_ROOT / "train.py").write_text("train")',
    '    snap_id = "snap-1234567890abcdef"',
    '    frozen = Path(create_snapshot(snap_id, "train.py")["snapshotPath"])',
    '    assert (frozen / "train.py").is_file() and (frozen / "tracked.py").is_file()',
    '    assert not (frozen / "ignored.bin").exists()',
    '    files = snapshot_plan(WORKSPACE_ROOT, git_source=True)',
    '    for setting, boundary in (("SNAPSHOT_MAX_FILES", len(files)), ("SNAPSHOT_MAX_BYTES", sum(size for _, size in files))):',
    '        for limit in (boundary, boundary + 1):',
    '            with patch("__main__." + setting, limit):',
    '                assert snapshot_plan(WORKSPACE_ROOT, git_source=True) == files, (setting, limit)',
    '        with patch("__main__." + setting, boundary - 1):',
    '            try: snapshot_plan(WORKSPACE_ROOT, git_source=True)',
    '            except ValueError as error: assert "512 MiB" in str(error), (setting, error)',
    '            else: raise AssertionError(f"Snapshot exceeded {setting}")',
    '    second = "snap-2234567890abcdef"',
    '    with patch("__main__.SNAPSHOT_MAX_BYTES", 2):',
    '        try: create_snapshot(second, "train.py")',
    '        except ValueError as error: assert "512 MiB" in str(error)',
    '        else: raise AssertionError("Oversized source was accepted")',
    '    assert not (frozen.parent / second).exists()',
    '    with patch("__main__.RETAINED_SNAPSHOT_MAX_BYTES", 1):',
    '        try: create_snapshot(second, "train.py")',
    '        except ValueError as error: assert "retained snapshot budget" in str(error)',
    '        else: raise AssertionError("Retained snapshots did not count towards the aggregate budget")',
    '    assert not (frozen.parent / second).exists()',
    '    with patch("__main__.preflight_hub", side_effect=ValueError("shared .hub permissions")), patch.object(subprocess, "run") as command:',
    '        try: submit_sbatch("#!/bin/bash", snap_id)',
    '        except ValueError as error: assert "shared .hub permissions" in str(error)',
    '        else: raise AssertionError("Submission proceeded without a writable shared hub")',
    '        assert not command.called',
    '    subfolder = WORKSPACE_ROOT / "nested"',
    '    subfolder.mkdir()',
    '    (subfolder / "train.py").write_text("nested")',
    '    (subfolder / "ignored.bin").write_text("ignored from the parent Git root")',
    '    WORKSPACE_ROOT = subfolder',
    '    nested = Path(create_snapshot(second, "train.py")["snapshotPath"])',
    '    assert (nested / "train.py").is_file() and not (nested / "ignored.bin").exists()',
    '    with patch("__main__.run_cmd", return_value=(1, "", "Git unavailable")):',
    '        try: snapshot_plan(subfolder, git_source=True)',
    '        except ValueError as error: assert "Git workspace" in str(error)',
    '        else: raise AssertionError("Nested Git workspace fell back to copying ignored files")',
    '    if os.name == "posix":',
    '        workspace = Path(root) / "group-project"',
    '        workspace.mkdir()',
    '        workspace.chmod(0o2770)',
    '        WORKSPACE_ROOT = workspace',
    '        previous_umask = os.umask(0o022)',
    '        try: preflight_hub("jobs")',
    '        finally: os.umask(previous_umask)',
    '        jobs = workspace / ".hub/jobs"',
    '        assert jobs.stat().st_gid == workspace.stat().st_gid and jobs.stat().st_mode & 0o070 == 0o070',
    '        jobs.chmod(0o2750)',
    '        try: preflight_hub("jobs")',
    '        except ValueError as error: assert "project group" in str(error)',
    '        else: raise AssertionError("A misconfigured directory passed permission checks")',
    '        assert jobs.stat().st_mode & 0o777 == 0o750',
  ].join('\n');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-'], { input: testCode, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('remote run notes persist per owner and retention protects active attempts', () => {
  const testCode = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'import tempfile',
    'from unittest.mock import patch',
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    '    name = "snap-1234567890abcdef-private"',
    '    run_dir = WORKSPACE_ROOT / ".hub/runs" / name',
    '    run_dir.mkdir(mode=0o700, parents=True)',
    '    key = workdir_record_key(run_dir)',
    '    record = {"id": "123", "executionVersion": 2, "recordKey": key, "name": "training"}',
    '    write_job_json(WORKSPACE_ROOT / ".hub/jobs/123.json", record, 0o600)',
    '    note = {"id": "note-1", "author": "test", "text": "converged", "timestamp": "2026-01-01T00:00:00Z"}',
    '    params = {"jobId": "123", "recordKey": key}',
    '    assert handle_request({"method": "run_note", "params": {**params, "note": note}})["notes"] == [note]',
    '    assert handle_request({"method": "run_note", "params": {**params, "note": note}})["notes"] == [note]',
    '    for _ in range(2):',
    '        assert handle_request({"method": "run_best", "params": {**params, "selected": True}})["isBest"] is True',
    '    assert "notes" not in job_summary(record) and "isBest" not in job_summary(record)',
    '    with patch("__main__.run_cmd", return_value=(1, "", "accounting unavailable")):',
    '        history = job_history(["123"], {"123": key})["records"][0]',
    '        assert history["notes"] == [note] and history["isBest"] is True',
    '    assert not handle_request({"method": "run_best", "params": {**params, "selected": False}})["isBest"]',
    '    notes = [note]',
    '    for count, text in enumerate(("fixed", "completed café", "x" * 4000), start=2):',
    '        entry = {**note, "id": f"note-{count}", "text": text}',
    '        notes.insert(0, entry)',
    '        for _ in range(count):',
    '            assert handle_request({"method": "run_note", "params": {**params, "note": entry}})["notes"] == notes, count',
    '    status_path = WORKSPACE_ROOT / ".hub/job-status" / f"{key}.json"',
    '    now = int(time.time())',
    '    old = now - RUN_RETENTION_SECONDS - 30',
    '    write_job_json(status_path, {"id": key, "jobId": "123", "state": "COMPLETED", "observedAt": old}, 0o644)',
    '    os.utime(run_dir, (old, old))',
    '    prune_finished_runs(set(), {}, now + 3601)',
    '    assert run_dir.is_dir(), "Team-visible accounting must not authorize deletion"',
    '    evidence = run_state_directory(create=True) / "terminal" / f"{key}.json"',
    '    write_job_json(evidence, {"id": key, "jobId": "123", "state": "COMPLETED", "observedAt": old}, 0o600)',
    '    prune_finished_runs({"123"}, {"123": key}, now + 7202)',
    '    assert run_dir.is_dir()',
    '    prune_finished_runs(set(), {}, now + 10803)',
    '    assert not run_dir.exists() and status_path.exists()',
    '    checked_at = now + 14404',
    '    cutoff = checked_at - RUN_RETENTION_SECONDS',
    '    for index, (state, age_offset, evidence_offset) in enumerate((',
    '        ("COMPLETED", 0, 0), ("FAILED", -1, -1), ("COMPLETED", 1, 0),',
    '        ("COMPLETED", 0, 1), ("PREEMPTED", -1, -1), ("RUNNING", -1, -1),',
    '    )):',
    '        attempt = run_dir.with_name(f"snap-1234567890abcdef-{index}")',
    '        attempt.mkdir(mode=0o700)',
    '        os.utime(attempt, (cutoff + age_offset, cutoff + age_offset))',
    '        attempt_key = workdir_record_key(attempt)',
    '        write_job_json(evidence.with_name(f"{attempt_key}.json"), {',
    '            "id": attempt_key, "jobId": str(index + 1), "state": state, "observedAt": cutoff + evidence_offset,',
    '        }, 0o600)',
    '    prune_finished_runs(set(), {}, checked_at)',
    '    assert {attempt.name for attempt in run_dir.parent.iterdir()} == {f"snap-1234567890abcdef-{i}" for i in range(2, 6)}',
  ].join('\n');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-'], { input: testCode, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('the Python agent preserves unrelated staging and rejects saves to deleted files', () => {
  const testCode = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'import tempfile',
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    '    conflict = write_file("removed.py", "stale draft", expected_mtime_ms=17)',
    '    assert conflict["conflict"] and not (WORKSPACE_ROOT / "removed.py").exists()',
    '    oversized = WORKSPACE_ROOT / "external.py"',
    '    oversized.write_bytes(b"x" * (INLINE_FILE_MAX_BYTES + 1))',
    '    conflict = write_file("external.py", "stale draft", expected_mtime_ms=17)',
    '    assert conflict["conflict"] and "serverContent" not in conflict and "exceeds 2 MB" in conflict["error"]',
    '    assert oversized.stat().st_size == INLINE_FILE_MAX_BYTES + 1',
    '    assert run_cmd(["git", "init", "-b", "main"])[0] == 0',
    '    assert run_cmd(["git", "config", "user.name", "GridHelm"])[0] == 0',
    '    assert run_cmd(["git", "config", "user.email", "test@example.org"])[0] == 0',
    '    for name in ["chosen.py", "other.py", ".env"]:',
    '        (WORKSPACE_ROOT / name).write_text("example")',
    '    assert run_cmd(["git", "add", "--", "other.py"])[0] == 0',
    '    params = {"message": "Reviewed file", "paths": ["chosen.py"], "expectedBranch": "main"}',
    '    assert not handle_request({"method": "git_commit_branch", "params": params})["ok"]',
    '    assert run_cmd(["git", "diff", "--cached", "--name-only"])[1] == "other.py"',
    '    assert run_cmd(["git", "update-index", "--force-remove", "--", "other.py"])[0] == 0',
    '    assert run_cmd(["git", "add", "--", ".env"])[0] == 0',
    '    assert not handle_request({"method": "git_commit_branch", "params": {**params, "paths": ["chosen.py", ".env"]}})["ok"]',
    '    assert run_cmd(["git", "diff", "--cached", "--name-only"])[1] == ".env"',
    '    assert run_cmd(["git", "update-index", "--force-remove", "--", ".env"])[0] == 0',
    '    stale = handle_request({"method": "git_commit_branch", "params": {**params, "expectedBranch": "other"}})',
    '    assert stale == {"ok": False, "branchChanged": True}',
    '    assert run_cmd(["git", "diff", "--cached", "--name-only"])[1] == ""',
    '    assert run_cmd(["git", "config", "user.name", ""])[0] == 0',
    '    assert handle_request({"method": "git_commit_branch", "params": params}) == {"ok": False}',
    '    assert run_cmd(["git", "config", "user.name", "GridHelm"])[0] == 0',
    '    assert handle_request({"method": "git_commit_branch", "params": params})["ok"]',
    '    assert run_cmd(["git", "ls-tree", "--name-only", "HEAD"])[1] == "chosen.py"',
  ].join('\n');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-'], { input: testCode, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('workspace path validation and Python agent block secret files, git option injection, and unredacted logs', () => {
  for (const secretPath of ['.env', '.env.local', '.ssh/id_rsa', '.aws/credentials', 'certs/tls.pem', 'private.key']) {
    assert.throws(() => resolveWorkspacePath(process.cwd(), secretPath), /private/i);
  }
  const testCode = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'import tempfile',
    'from unittest.mock import patch',
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    '    (WORKSPACE_ROOT / ".env").write_text("SECRET=1")',
    '    (WORKSPACE_ROOT / ".env.example").write_text("KEY=placeholder")',
    '    (WORKSPACE_ROOT / "tls.pem").write_text("cert")',
    '    (WORKSPACE_ROOT / "train.py").write_text("print(1)")',
    '    listed = {e["name"] for e in list_folder(".")}',
    '    assert "train.py" in listed and ".env.example" in listed',
    '    assert ".env" not in listed and "tls.pem" not in listed',
    '    for blocked in [".env", ".env.prod", ".ssh/id_rsa", "tls.pem", "a.key"]:',
    '        try:',
    '            read_file(blocked)',
    '            raise AssertionError(f"Expected {blocked} to be rejected")',
    '        except ValueError:',
    '            pass',
    '    assert read_file(".env.example")["content"] == "KEY=placeholder"',
    '    for bad_branch in ["--force", "-B", "../evil", "bad..name"]:',
    '        res = handle_request({"method": "git_checkout", "params": {"branch": bad_branch}})',
    '        assert res["ok"] is False',
    '    log_file = WORKSPACE_ROOT / ".hub" / "logs" / "slurm-99.out"',
    '    log_file.parent.mkdir(parents=True, exist_ok=True)',
    '    log_file.write_text("API_KEY=supersecret123\\nhttps://alice:hunter2@db.example/app\\nsk-proj-abcdefghijklmnopqrstuvwxyz12345\\n")',
    '    log_res = read_job_log(".hub/logs/slurm-99.out", None, final=True)',
    '    joined = "\\n".join(log_res["lines"])',
    '    assert "supersecret123" not in joined and "hunter2" not in joined and "sk-proj-" not in joined',
    '    with patch("__main__.run_cmd", return_value=(0, "0, NVIDIA A100, [N/A], 1024, 81920, 42, [Not Supported], [N/A]", "")):',
    '        gpus = query_nvidia_smi()["gpus"]',
    '        assert len(gpus) == 1 and gpus[0]["utilizationPct"] == 0.0 and gpus[0]["powerW"] == 0 and gpus[0]["maxPowerW"] == 300',
    '    # git_checkout uses git switch (never overwrites a tracked file matching branch name) and git_overview hides protected files',
    '    assert run_cmd(["git", "init", "-b", "main"])[0] == 0',
    '    assert run_cmd(["git", "config", "user.name", "GridHelm"])[0] == 0',
    '    assert run_cmd(["git", "config", "user.email", "test@example.org"])[0] == 0',
    '    assert run_cmd(["git", "add", "--", "train.py"])[0] == 0',
    '    assert run_cmd(["git", "commit", "-m", "init"])[0] == 0',
    '    (WORKSPACE_ROOT / "train.py").write_text("print(2)")',
    '    (WORKSPACE_ROOT / ".env.review").write_text("SECRET=2")',
    '    assert handle_request({"method": "git_checkout", "params": {"branch": "train.py"}})["ok"] is False',
    '    assert (WORKSPACE_ROOT / "train.py").read_text() == "print(2)"',
    '    overview = git_overview()',
    '    assert "train.py" in overview["dirtyPaths"] and ".env.review" not in overview["dirtyPaths"]',
    '    # newline detection preserves CRLF even when the first line exceeds 4096 bytes and handles trailing CR at the 2 MB limit',
    '    long_crlf = WORKSPACE_ROOT / "long_crlf.txt"',
    '    long_crlf.write_bytes((b"a" * 5000) + b"\\r\\nsecond\\r\\n")',
    '    assert write_file("long_crlf.txt", ("a" * 5000) + "\\nupdated\\n")["ok"] is True',
    '    assert long_crlf.read_bytes() == (b"a" * 5000) + b"\\r\\nupdated\\r\\n"',
    '    max_cr = WORKSPACE_ROOT / "max_cr.txt"',
    '    max_cr.write_bytes((b"b" * (INLINE_FILE_MAX_BYTES - 1)) + b"\\r")',
    '    assert write_file("max_cr.txt", "line1\\nline2\\n")["ok"] is True',
    '    assert max_cr.read_bytes() == b"line1\\rline2\\r"',
    '    # oversized HEAD blob is marked headUnavailable instead of buffered or substituted',
    '    big = WORKSPACE_ROOT / "big.txt"',
    '    big.write_bytes(b"x" * (INLINE_FILE_MAX_BYTES + 100))',
    '    assert run_cmd(["git", "add", "--", "big.txt"])[0] == 0',
    '    assert run_cmd(["git", "commit", "-m", "big"])[0] == 0',
    '    big.write_text("small now\\n")',
    '    opened = read_file("big.txt")',
    '    assert opened["content"] == "small now\\n" and opened["headContent"] == "" and opened["headUnavailable"] is True',
  ].join('\n');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-'], { input: testCode, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
