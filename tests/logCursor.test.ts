import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { CLUSTER_AGENT_PROTOCOL, CLUSTER_AGENT_PY } from '../src/data/agentScript.ts';

test('the cluster log cursor counts identical samples and waits for complete lines', () => {
  const script = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'import tempfile',
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    `    assert handle_request({"method": "ping"})["protocolVersion"] == ${CLUSTER_AGENT_PROTOCOL}`,
    '    file = WORKSPACE_ROOT / "job.out"',
    '    file.write_bytes(b"loss=1\\nloss=")',
    '    first = read_job_log("job.out", None)',
    '    assert first["appendedLines"] == ["loss=1"]',
    '    assert read_job_log("job.out", first["cursor"])["appendedLines"] == []',
    '    with file.open("ab") as output:',
    '        output.write(b"1\\nloss=1\\n")',
    '    second = read_job_log("job.out", first["cursor"])',
    '    assert second["appendedLines"] == ["loss=1", "loss=1"]',
    '    with file.open("ab") as output:',
    '        output.write(b"step finished\\n" * 10000 + b"val_loss=0.25")',
    '    current = second["cursor"]',
    '    count = 0',
    '    while current["offset"] < file.stat().st_size:',
    '        chunk = read_job_log("job.out", current, final=True)',
    '        assert chunk["hasMore"] == (chunk["cursor"]["offset"] < file.stat().st_size)',
    '        assert chunk["cursor"]["offset"] > current["offset"]',
    '        current = chunk["cursor"]',
    '        count += len(chunk["appendedLines"])',
    '    assert count == 10001 and len(chunk["lines"]) == 200',
    '    assert chunk["appendedLines"][-1] == "val_loss=0.25" and not chunk["hasMore"]',
  ].join('\n');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-'], { input: script, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('polling delivers the same log records for every byte split', () => {
  const script = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    '    file = WORKSPACE_ROOT / "job.out"',
    '    records = ["loss=1", "", "loss=1", "epoch: café 測試", "finished"]',
    '    data = chr(10).join(records).encode("utf-8")',
    '    for split in range(len(data) + 1):',
    '        file.write_bytes(data[:split])',
    '        first = read_job_log(file.name, None)',
    '        complete = data[:split].count(bytes([10]))',
    '        assert first["appendedLines"] == records[:complete], split',
    '        assert read_job_log(file.name, first["cursor"])["appendedLines"] == [], split',
    '        with file.open("ab") as output: output.write(data[split:])',
    '        second = read_job_log(file.name, first["cursor"])',
    '        assert second["appendedLines"] == records[complete:-1], split',
    '        final = read_job_log(file.name, second["cursor"], final=True)',
    '        assert final["appendedLines"] == records[-1:] and not final["hasMore"], split',
    '        assert final["cursor"]["offset"] == len(data), split',
    '        assert read_job_log(file.name, final["cursor"], final=True)["appendedLines"] == [], split',
  ].join('\n');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-'], { input: script, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('the cursor finds new records after truncation or replacement', () => {
  const script = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    '    file = WORKSPACE_ROOT / "job.out"',
    '    for count in (1, 7, 201):',
    '        original = b"previous record\\n" * count',
    '        file.write_bytes(original)',
    '        cursor = read_job_log(file.name, None)["cursor"]',
    '        file.write_bytes(b"new\\n")',
    '        assert read_job_log(file.name, cursor)["appendedLines"] == ["new"], count',
    '        replacement = WORKSPACE_ROOT / "replacement.out"',
    '        replacement.write_bytes(original + b"replacement\\n")',
    '        replacement.replace(file)',
    '        restarted = read_job_log(file.name, cursor)',
    '        assert restarted["appendedLines"] == ["previous record"] * count + ["replacement"], count',
    '        assert read_job_log(file.name, restarted["cursor"])["appendedLines"] == [], count',
  ].join('\n');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-'], { input: script, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
