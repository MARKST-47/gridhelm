export class InvalidJobRequest extends Error {}

export function parseJobRequest(body: Record<string, unknown>) {
  const { name, script, partition, gpus, memoryGb, timeLimit, customSlurm } = body;
  const jobName = typeof name === 'string' ? name.trim() : '';
  const scriptPath = typeof script === 'string' ? script.trim() : '';
  const jobPartition = partition ?? 'gpu-a100';
  const gpuCount = Number(gpus ?? 1);
  const memory = Number(memoryGb ?? 64);
  const duration = timeLimit ?? '04:00:00';
  if (!/^[a-zA-Z0-9_.-][a-zA-Z0-9_. -]{0,79}$/.test(jobName)) throw new InvalidJobRequest('Enter a job name using letters, numbers, spaces, dots, dashes or underscores.');
  if (!/^[\w.][\w./ -]*\.py$/i.test(scriptPath) || scriptPath.split('/').some((part) => !part || ['.', '..', '.git', '.hub'].includes(part.toLowerCase()))) {
    throw new InvalidJobRequest('Choose a Python script inside the workspace.');
  }
  if (typeof jobPartition !== 'string' || !/^[\w.-]+$/.test(jobPartition)) throw new InvalidJobRequest('Invalid Slurm partition.');
  if (!Number.isInteger(gpuCount) || gpuCount < 1 || gpuCount > 8 ||
      !Number.isInteger(memory) || memory < 16 || memory > 512) throw new InvalidJobRequest('Invalid GPU or memory request.');
  if (typeof duration !== 'string' || !/^(?:\d+-)?\d{1,5}(?::[0-5]\d){0,2}$/.test(duration)) throw new InvalidJobRequest('Invalid Slurm time limit.');
  if (typeof customSlurm === 'string' && (customSlurm.includes('\0') || customSlurm.length > 32768)) {
    throw new InvalidJobRequest('Custom Slurm scripts must be plain text and at most 32,768 characters.');
  }
  return { name: jobName, script: scriptPath, partition: jobPartition, gpus: gpuCount, memoryGb: memory, timeLimit: duration,
    customSlurm: typeof customSlurm === 'string' ? customSlurm : '' };
}

export function makeSlurmScript(job: ReturnType<typeof parseJobRequest>, snapshotId?: string): string {
  if (snapshotId && !/^snap-[a-f0-9]{16}$/.test(snapshotId)) throw new InvalidJobRequest('Invalid snapshot ID.');
  const gpuResource = job.partition === 'gpu-h100' ? 'gpu:h100' : job.partition === 'gpu-a100' ? 'gpu:a100' : 'gpu';
  const runner = job.gpus > 1 ? 'torchrun --nproc_per_node=' + job.gpus : 'python3 -u';
  return [
    '#!/bin/bash',
    '#SBATCH --job-name="' + job.name + '"',
    '#SBATCH --partition=' + job.partition,
    '#SBATCH --gres=' + gpuResource + ':' + job.gpus,
    '#SBATCH --mem=' + job.memoryGb + 'G',
    '#SBATCH --time=' + job.timeLimit,
    '#SBATCH --output=.hub/logs/slurm-%j.out',
    '',
    'set -e',
    snapshotId ? "export GRIDHELM_SNAPSHOT='" + snapshotId + "'" : ': "${GRIDHELM_SNAPSHOT:?Snapshot ID is assigned on submission}"',
    'export MLFLOW_TRACKING_URI="${MLFLOW_TRACKING_URI:-${GRIDHELM_WORKSPACE:?Workspace is assigned on submission}/.mlflow}"',
    'export MLFLOW_ALLOW_FILE_STORE="${MLFLOW_ALLOW_FILE_STORE:-true}"',
    'cd -- "${GRIDHELM_RUN_DIRECTORY:?Run directory is assigned on submission}"',
    "exec " + runner + " -- '" + job.script + "'",
  ].join('\n') + '\n';
}
