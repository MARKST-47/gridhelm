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
