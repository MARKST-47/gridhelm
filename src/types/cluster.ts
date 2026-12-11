export type PanelId = 'code' | 'jobs' | 'results' | 'team';

export type EditMode = 'browser' | 'local-sync';

export type ClusterConnectionMode = 'ssh' | 'local';

export interface FileNote {
  id: string;
  author: string;
  text: string;
  timestamp: string;
}

export interface FolderEntry {
  name: string;
  path: string;
  isDir: boolean;
  mtimeMs: number;
  sizeBytes: number;
}

export interface WorkspaceFile {
  path: string;
  name: string;
  language: 'python' | 'yaml' | 'json' | 'markdown' | 'text';
  content: string;
  headContent: string;
  headUnavailable?: boolean;
  lastModified: string;
  modifiedBy: string;
  modifiedAtMs: number;
  sizeBytes: number;
  hasConflict?: boolean;
  rebaseConflict?: boolean;
  incomingContent?: string;
  notes?: FileNote[];
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  message: string;
  timestamp: string;
  branch: string;
}

export interface GitPushTarget {
  source: string;
  remote: string;
  destination: string;
  endpointId: string;
}

export interface IncomingUpdate {
  branch: string;
  author: string;
  commitsCount: number;
  summary: string;
  commits: GitCommit[];
}

export interface CodeSnapshot {
  id: string;
  commitHash: string;
  branch: string;
  hasUncommittedPatch: boolean;
  patchSummary: string;
  diffPreview: string;
  createdAt: string;
  author: string;
}

export type JobState = 'RUNNING' | 'PENDING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';

export interface SlurmJob {
  id: string;
  name: string;
  user: string;
  script: string;
  partition: string;
  gpus: number;
  gpuType: string;
  memoryGb: number;
  timeLimit: string;
  state: JobState;
  node: string;
  resourceLabels?: string[];
  arrayJob?: boolean;
  runtime: string;
  runtimeSeconds: number;
  estimatedStart: string;
  submittedAt: string;
  snapshotId: string;
  mlflowRunId: string;
  runnerType: 'slurm' | 'local-process';
  progress: {
    current: number;
    total: number;
    label: string;
    eta: string;
  } | null;
  failureReason?: string;
  logs: string[];
  slurmScript: string;
  retryable?: boolean;
  recordKey?: string;
}

export interface JobPreset {
  id: string;
  name: string;
  script: string;
  partition: string;
  gpus: number;
  gpuType: string;
  memoryGb: number;
  timeLimit: string;
}

export interface GpuDevice {
  node: string;
  index: number;
  model: string;
  utilizationPct: number;
  memoryUsedGb: number;
  memoryTotalGb: number;
  tempC: number;
  powerW: number;
  maxPowerW: number;
}

export interface MetricPoint {
  step: number;
  trainLoss: number;
  valLoss: number;
  lr: number;
  throughput: number;
}

export interface ExperimentRun {
  id: string;
  name: string;
  jobId: string;
  snapshotId: string;
  recordKey?: string;
  user: string;
  status: 'FINISHED' | 'RUNNING' | 'FAILED' | 'PENDING' | 'UNKNOWN';
  statusDetail?: string;
  startedAt: string;
  duration: string;
  isBest: boolean;
  params: Record<string, string | number>;
  metrics: {
    valLoss: number;
    trainLoss: number;
    perplexity: number;
    tokensPerSec: number;
  };
  series: MetricPoint[];
  artifacts: {
    name: string;
    type: 'csv' | 'plot' | 'log';
    size: string;
    preview: string;
    plotPoints?: number[];
  }[];
  notes: FileNote[];
}

export interface TeamMember {
  id: string;
  name: string;
  role: string;
  worktree: string;
  updatedAtMs: number;
  currentPanel: PanelId;
  viewingTarget: string;
}

export interface ActivityEvent {
  id: string;
  actor: string;
  action: string;
  target: string;
  targetPanel: PanelId;
  targetId?: string;
  timestamp: string;
}

export interface SlurmQueueHealth {
  status: 'fresh' | 'stale' | 'unavailable';
  lastSuccessAt: number | null;
}

export interface ConnectionInfo {
  mode: ClusterConnectionMode;
  host: string;
  user: string;
  jumpHost?: string;
  sshPort?: number;
  worktreePath: string;
  windowsWorkspace?: boolean;
  sshConnected: boolean;
  sshError?: string;
  agentPid: number;
  agentRamMb: number;
  mlflowTunnelOpen: boolean;
  mlflowLocalUrl: string;
  slurmAvailable: boolean;
  slurmVersion: string;
  slurmQueue?: SlurmQueueHealth;
  lastSyncMs: number;
}

export interface ClusterState {
  connection: ConnectionInfo;
  currentBranch: string;
  branches: string[];
  editMode: EditMode;
  entries: FolderEntry[];
  dirtyPaths: string[];
  conflictPaths: string[];
  activeFile: WorkspaceFile | null;
  commits: GitCommit[];
  incomingUpdate: IncomingUpdate | null;
  snapshots: CodeSnapshot[];
  jobs: SlurmJob[];
  presets: JobPreset[];
  gpus: GpuDevice[];
  runs: ExperimentRun[];
  team: TeamMember[];
  activities: ActivityEvent[];
}
