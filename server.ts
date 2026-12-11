import express from 'express';
import http from 'http';
import path from 'path';
import os from 'os';
import fs from 'fs';
import crypto from 'crypto';
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'child_process';
import { promisify } from 'util';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { isLocalRequest, isProtectedSecretSegment, resolveLocalWorkspaceRoot, resolveWorkspacePath, validateWorkspacePath } from './workspaceSecurity.ts';
import { CommitBranchChanged, CommitError, CommitInterrupted, commitReviewedPaths, isProtectedGitPath, readGitChanges } from './gitWorkspace.ts';
import { copyLocalSnapshot, enforceLocalSnapshotBudget, localGitSnapshotCandidates, prepareLocalSnapshot, removeLocalCopy } from './localSnapshot.ts';
import { makeSlurmScript, parseJobRequest } from './slurm.ts';
import { matchesSlurmAction, observeSlurmQueue, reconcileSlurmState, retrySlurmLogRead, sameSlurmRecord, schedulerState, slurmResourceLabels } from './slurmStatus.ts';
import { CLUSTER_AGENT_PROTOCOL, CLUSTER_AGENT_PY } from './src/data/agentScript.ts';
import { parseSshWorkspace, sshAgentUnavailable, sshConnectionMessage } from './sshWorkspace.ts';
import { isMlflowReady, startMlflowTunnel } from './sshTunnel.ts';
import type {
  ActivityEvent,
  ClusterConnectionMode,
  ClusterState,
  CodeSnapshot,
  EditMode,
  ExperimentRun,
  FileNote,
  FolderEntry,
  GitCommit,
  GpuDevice,
  GitPushTarget,
  IncomingUpdate,
  JobPreset,
  MetricPoint,
  PanelId,
  SlurmJob,
  TeamMember,
  WorkspaceFile,
} from './src/types/cluster.ts';

dotenv.config();

const execFileAsync = promisify(execFile);

const app = express();
const PORT = 3000;
const HOST = '127.0.0.1';
const launchKey = crypto.randomBytes(32).toString('hex');
const MAX_EDITOR_BYTES = 2 * 1024 * 1024;
const AGENT_UPGRADE_REQUIRED = 'Download and install the current GridHelm agent for your server.';
const PRODUCTION_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
const post = (route: string, ...handlers: express.RequestHandler[]) => app.post(route, ...handlers.map(
  (handler): express.RequestHandler => (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  },
));

app.disable('x-powered-by');
app.use((req, res, next) => {
  if (!isLocalRequest(req.headers.host, req.headers.origin, req.get('Sec-Fetch-Site'), PORT)) {
    res.status(403).json({ error: 'GridHelm is available only from its local origin.' });
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (process.env.NODE_ENV === 'production') res.setHeader('Content-Security-Policy', PRODUCTION_CSP);
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '4mb' }));

const SAFE_HOST_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/;
const SAFE_USER_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/;
const SAFE_JUMP_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._@-]*$/;
const SAFE_BRANCH_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/;
const MAX_SESSIONS = 32;
const MAX_SSE_CLIENTS_PER_SESSION = 16;
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const normalizeFsPath = (value: string) => (CASE_INSENSITIVE_FS ? value.toLowerCase() : value);

const BLOCKED_LOCAL_PREFIXES = new Set([
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/proc',
  '/root',
  '/sbin',
  '/sys',
  '/usr',
  '/var/run',
  ...(process.platform === 'darwin'
    ? ['/System', '/Library', '/Applications', '/private/var']
    : []),
  ...(process.platform === 'win32'
    ? [process.env.SystemRoot || 'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData']
    : []),
].flatMap((directory) => {
  const absolute = path.resolve(directory);
  try {
    return [normalizeFsPath(absolute), normalizeFsPath(fs.realpathSync.native(absolute))];
  } catch {
    return [normalizeFsPath(absolute)];
  }
}));

const IGNORED_DIRS = new Set(['.git', '__pycache__', 'checkpoints', '.venv', '.hub', 'node_modules']);

interface LocalJobProc {
  proc: ChildProcess;
  job: SlurmJob;
  runDirectory: string;
  startedAtMs: number;
  submittedBy: string;
  cancellationRequested: boolean;
  stopTimer?: NodeJS.Timeout;
}

interface ClusterJobRecord {
  id: string;
  name: string;
  user: string;
  script?: string;
  partition: string;
  gpus?: number;
  gpuType?: string;
  memoryGb?: number;
  timeLimit?: string;
  submittedAt: string;
  snapshot?: CodeSnapshot;
  snapshotId?: string;
  slurmScript?: string;
  shared?: boolean;
  executionVersion?: number;
  arrayJob?: boolean;
  recordKey?: string;
  notes?: FileNote[];
  isBest?: boolean;
  state?: string;
  runtime?: string;
}

interface SshLogCursor {
  file: string;
  offset: number;
  discard?: boolean;
}

interface SessionContext {
  token: string;
  mode: ClusterConnectionMode;
  state: ClusterState;
  currentDir: string;
  selectedFilePath: string | null;
  sseClients: Set<express.Response>;
  visibleSseClients: Set<express.Response>;
  sshProcess: ChildProcessWithoutNullStreams | null;
  mlflowTunnel: ReturnType<typeof startMlflowTunnel> | null;
  sshMasterSocket?: string;
  sshBuffer: string;
  rpcSeq: number;
  pendingRpc: Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>;
  activeRequests: number;
  lastActiveAt: number;
  pollTimer: NodeJS.Timeout | null;
  sshArgs?: string[];
  sshRefreshPending?: boolean;
  nextQueueRefresh?: number;
  queuePollDelay?: number;
  queueRefreshSequence?: number;
  annotationRevision?: number;
  nextWorkspaceRefresh?: number;
  nextSshRetry?: number;
  focusedJobId?: string;
  sshLogCursors?: Map<string, SshLogCursor>;
  sshLogsPending?: Set<string>;
  sshFinalLogs?: Map<string, { key: string; failures: number; retryAt: number }>;
  fileSelectionVersion?: number;
  connectionPending?: Promise<void>;
}

const sessions = new Map<string, SessionContext>();
const localJobsByWorkspace = new Map<string, Map<string, LocalJobProc>>();
const eventState = new WeakMap<express.Response, Map<string, string>>();
const SESSION_IDLE_MS = 5 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (!session.activeRequests && now - session.lastActiveAt >= SESSION_IDLE_MS) {
      destroySession(token, true);
    }
  }
}, 30000).unref();

function extractBearerToken(req: express.Request): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice(7).trim() || null;
  }
  return null;
}

function getSessionFromReq(req: express.Request): SessionContext | null {
  const token = extractBearerToken(req);
  if (!token) return null;
  return sessions.get(token) || null;
}

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const session = getSessionFromReq(req);
  if (!session) {
    res.status(401).json({ error: 'Authentication required. Please log in to a cluster or workspace.' });
    return;
  }
  session.activeRequests++;
  session.lastActiveAt = Date.now();
  res.once('close', () => {
    session.activeRequests--;
    session.lastActiveAt = Date.now();
  });
  (req as express.Request & { clusterSession: SessionContext }).clusterSession = session;
  next();
}

function getCtx(req: express.Request): SessionContext {
  return (req as express.Request & { clusterSession: SessionContext }).clusterSession;
}

function formatDuration(totalSeconds: number): string {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  return [hrs, mins, secs].map((n) => String(n).padStart(2, '0')).join(':');
}

function detectLanguage(filePath: string): WorkspaceFile['language'] {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.md')) return 'markdown';
  return 'text';
}

function nowTimeLabel(ms?: number): string {
  return (ms !== undefined ? new Date(ms) : new Date()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function isAllowedLocalRoot(absPath: string): boolean {
  const normalized = path.resolve(absPath);
  if (normalized === path.parse(normalized).root) return false;
  const cmp = normalizeFsPath(normalized);
  for (const blocked of BLOCKED_LOCAL_PREFIXES) {
    if (cmp === blocked || cmp.startsWith(blocked + path.sep) || blocked.startsWith(cmp + path.sep)) {
      return false;
    }
  }
  return normalized.length > 1;
}

function broadcastState(session: SessionContext) {
  if (!session.sseClients.size) return;
  const entries = Object.entries(session.state).map(([key, value]) => [key, JSON.stringify(value)] as const);
  for (const res of session.sseClients) {
    try {
      if (res.writableLength > 16 * 1024 * 1024) {
        res.destroy();
        continue;
      }
      const previous = eventState.get(res);
      const changed = entries.filter(([key, value]) => previous?.get(key) !== value);
      if (!changed.length) continue;
      const fields = changed.map(([key, value]) => JSON.stringify(key) + ':' + (value ?? 'null'));
      res.write('data: {' + fields.join(',') + '}\n\n');
      eventState.set(res, new Map(entries));
    } catch {
      session.sseClients.delete(res);
      session.visibleSseClients.delete(res);
    }
  }
}

function closeSshProcesses(session: SessionContext) {
  for (const [, req] of session.pendingRpc) {
    clearTimeout(req.timer);
    req.reject(new Error('SSH connection closed'));
  }
  session.pendingRpc.clear();
  if (session.sshProcess) {
    session.sshProcess.kill();
    session.sshProcess = null;
  }
  session.sshBuffer = '';
  return session.mlflowTunnel?.close();
}

function destroySession(token: string, preserveLocalJobs = false) {
  const session = sessions.get(token);
  if (!session) return;
  if (session.pollTimer) {
    clearInterval(session.pollTimer);
    session.pollTimer = null;
  }
  if (!preserveLocalJobs && session.mode === 'local') {
    for (const record of localJobsFor(session)) {
      if (record.submittedBy === token) requestLocalJobCancellation(record);
    }
  }
  void closeSshProcesses(session)?.catch(() => {});
  for (const res of session.sseClients) {
    try {
      res.end();
    } catch {}
  }
  session.sseClients.clear();
  session.visibleSseClients.clear();
  sessions.delete(token);
}

function localJobsFor(session: SessionContext): LocalJobProc[] {
  const workspaceJobs = localJobsByWorkspace.get(session.state.connection.worktreePath);
  return workspaceJobs ? [...workspaceJobs.values()].filter(({ job }) => job.user === session.state.connection.user) : [];
}

function requestLocalJobCancellation(record: LocalJobProc): boolean {
  if (record.cancellationRequested) return false;
  const { proc } = record;
  try {
    if (proc.pid !== undefined && !proc.kill('SIGTERM')) return false;
  } catch {
    return false;
  }
  record.cancellationRequested = true;
  record.job.estimatedStart = 'Cancellation requested';
  record.stopTimer = setTimeout(() => {
    try {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    } catch {}
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  }, 5000);
  record.stopTimer.unref();
  return true;
}

const pendingLocalPublishes = new Map<string, { rootDir: string; job: SlurmJob; run?: ExperimentRun; timer: NodeJS.Timeout }>();

function flushLocalJobPublish(rootDir: string, job: SlurmJob, run?: ExperimentRun) {
  const key = rootDir + '\0' + job.id;
  const queued = pendingLocalPublishes.get(key);
  if (queued) {
    clearTimeout(queued.timer);
    pendingLocalPublishes.delete(key);
  }
  for (const session of sessions.values()) {
    if (session.mode !== 'local' || session.state.connection.worktreePath !== rootDir || session.state.connection.user !== job.user) continue;
    if (!session.state.jobs.some((entry) => entry.id === job.id)) session.state.jobs.unshift(job);
    if (run) {
      const view = session.state.runs.find((entry) => entry.id === run.id);
      if (view) {
        view.status = run.status;
        view.statusDetail = run.statusDetail;
        view.duration = run.duration;
        view.metrics = { ...run.metrics };
        view.series = [...run.series];
        view.artifacts = [...run.artifacts];
      } else {
        session.state.runs.unshift(structuredClone(run));
      }
    }
    broadcastState(session);
  }
}

function publishLocalJob(rootDir: string, job: SlurmJob, run?: ExperimentRun, immediate = false) {
  if (immediate) {
    flushLocalJobPublish(rootDir, job, run);
    return;
  }
  const key = rootDir + '\0' + job.id;
  const existing = pendingLocalPublishes.get(key);
  if (existing) {
    existing.job = job;
    if (run) existing.run = run;
    return;
  }
  const timer = setTimeout(() => {
    const item = pendingLocalPublishes.get(key);
    if (item) flushLocalJobPublish(item.rootDir, item.job, item.run);
  }, 80);
  timer.unref();
  pendingLocalPublishes.set(key, { rootDir, job, run, timer });
}

function callAgent(session: SessionContext, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!session.sshProcess || session.sshProcess.killed) {
      reject(new Error('SSH agent process is not running'));
      return;
    }
    const id = ++session.rpcSeq;
    const submitsJob = method === 'sbatch' || method === 'resubmit_job';
    const resolvesConflict = method === 'resolve_conflict';
    const pushesGit = method === 'git_push_branch';
    const pullsGit = method === 'git_pull';
    const commitsGit = method === 'git_commit_branch';
    // The conflict resolver has a 25 s Git budget. Allow time for SSH to deliver its reply.
    const timer = setTimeout(() => {
      session.pendingRpc.delete(id);
      reject(new Error(pushesGit ? pushUnconfirmed : pullsGit ? pullUnconfirmed : commitsGit ? commitUnconfirmed : resolvesConflict
        ? 'Merge outcome is unconfirmed. GridHelm will refresh Git status.'
        : submitsJob ? 'Slurm submission timed out. Check the queue before retrying.' : 'Agent RPC timed out on ' + method));
    }, method === 'create_snapshot' || commitsGit ? 120000 : resolvesConflict ? 35000 : submitsJob || pushesGit || pullsGit ? 25000 : 10000);

    session.pendingRpc.set(id, {
      resolve: (val) => resolve((val as Record<string, unknown>) || {}),
      reject,
      timer,
    });
    session.sshProcess.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

// ---------- Local .hub/ Persistence Helpers ----------

function getHubDir(rootDir: string): string {
  return resolveWorkspacePath(rootDir, '.hub', true);
}

function hubFile(rootDir: string, filename: string): string {
  return resolveWorkspacePath(rootDir, '.hub/' + filename, true);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 16 * 1024 * 1024) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function readLocalLogTail(filename: string, maxLines: number): string[] {
  if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return [];
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) return [];
    const start = Math.max(0, stat.size - 65536);
    const offset = Math.max(0, start - 1);
    const buffer = Buffer.alloc(stat.size - offset);
    const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, offset);
    const lines = buffer.toString('utf8', start ? 1 : 0, bytesRead).split('\n');
    if (start && buffer[0] !== 10) lines.shift();
    return lines.filter(Boolean).slice(-maxLines);
  } finally {
    fs.closeSync(descriptor);
  }
}

function readEditorText(filename: string): string | undefined {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollow);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_EDITOR_BYTES) return undefined;
    const buffer = Buffer.alloc(Math.min(stat.size + 1, MAX_EDITOR_BYTES + 1));
    const read = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    return read <= MAX_EDITOR_BYTES ? buffer.toString('utf8', 0, read) : undefined;
  } finally {
    fs.closeSync(descriptor);
  }
}

function writeJsonSafe(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = filePath + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filePath);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function writeFileAtomicSafe(filePath: string, data: string | Buffer) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error('Workspace symbolic links are not supported');
  }
  const temporary = path.join(dir, `.gridhelm-${crypto.randomBytes(8).toString('hex')}.tmp`);
  const mode = existing?.isFile() ? (existing.mode & 0o777) : 0o644;
  try {
    fs.writeFileSync(temporary, data, { flag: 'wx', mode });
    if (existing?.isFile()) {
      try { fs.chmodSync(temporary, mode); } catch {}
    }
    fs.renameSync(temporary, filePath);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function appendFileSafe(filePath: string, data: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | noFollow, 0o600);
  try {
    fs.writeSync(fd, data, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function appendActivityLocal(session: SessionContext, actor: string, action: string, target: string, targetPanel: PanelId, targetId?: string) {
  const event: ActivityEvent = {
    id: `act-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    actor,
    action,
    target,
    targetPanel,
    targetId,
    timestamp: nowTimeLabel(),
  };
  session.state.activities.unshift(event);
  if (session.state.activities.length > 40) {
    session.state.activities = session.state.activities.slice(0, 40);
  }
  if (session.mode === 'local') {
    appendFileSafe(hubFile(session.state.connection.worktreePath, 'activity.jsonl'), JSON.stringify(event) + '\n');
  }
}

function updatePresenceFileLocal(rootDir: string, user: string, panel: PanelId, target: string) {
  const hub = getHubDir(rootDir);
  fs.mkdirSync(hub, { recursive: true });
  const entry: TeamMember = {
    id: user.toLowerCase(),
    name: user,
    role: 'Cluster Researcher',
    worktree: rootDir,
    updatedAtMs: Date.now(),
    currentPanel: panel,
    viewingTarget: target,
  };
  writeJsonSafe(hubFile(rootDir, 'presence_' + user + '.json'), entry);
}

function loadLocalPresence(rootDir: string): TeamMember[] {
  const hub = getHubDir(rootDir);
  if (!fs.existsSync(hub)) return [];
  const team: TeamMember[] = [];
  for (const name of fs.readdirSync(hub)) {
    if (name.startsWith('presence_') && name.endsWith('.json')) {
      const m = readJsonSafe<TeamMember | null>(path.join(hub, name), null);
      if (m) team.push(m);
    }
  }
  return team;
}

function loadLocalHubState(rootDir: string): {
  team: TeamMember[];
  activities: ActivityEvent[];
  presets: JobPreset[];
  snapshots: CodeSnapshot[];
  runs: ExperimentRun[];
  notesByPath: Record<string, FileNote[]>;
} {
  const hub = getHubDir(rootDir);
  const team = loadLocalPresence(rootDir);

  const activities: ActivityEvent[] = [];
  const actFile = hubFile(rootDir, 'activity.jsonl');
  for (const line of readLocalLogTail(actFile, 40).reverse()) {
    try {
      activities.push(JSON.parse(line) as ActivityEvent);
    } catch {}
  }

  const presets = readJsonSafe<JobPreset[]>(path.join(hub, 'presets.json'), []);
  const snapshots = readJsonSafe<CodeSnapshot[]>(path.join(hub, 'snapshots.json'), []);
  const legacyRuns = readJsonSafe<ExperimentRun[]>(path.join(hub, 'runs.json'), []);
  const runDirectory = hubFile(rootDir, 'runs');
  const runs: ExperimentRun[] = [];
  if (fs.existsSync(runDirectory)) {
    for (const file of fs.readdirSync(runDirectory).sort().reverse()) {
      if (!/^run-[\w-]+\.json$/.test(file)) continue;
      const run = readJsonSafe<ExperimentRun | null>(path.join(runDirectory, file), null);
      if (run && run.id + '.json' === file) runs.push(run);
    }
  }
  const seen = new Set(runs.map((run) => run.id));
  for (const run of legacyRuns) {
    if (!seen.has(run.id)) {
      runs.push(run);
      seen.add(run.id);
    }
  }
  const notesByPath = readJsonSafe<Record<string, FileNote[]>>(path.join(hub, 'notes.json'), {});
  const bestDoc = readJsonSafe<{ runId: string | null }>(path.join(hub, 'best_run.json'), { runId: null });

  for (const r of runs) {
    r.isBest = bestDoc.runId === r.id;
    for (const artifact of r.artifacts ?? []) {
      if (artifact.type === 'log' && typeof artifact.preview === 'string') artifact.preview = redactJobText(artifact.preview);
    }
    if (r.status === 'RUNNING') {
      const active = localJobsByWorkspace.get(rootDir)?.get(r.jobId);
      if (active?.job.mlflowRunId !== r.id || active.job.user !== r.user) {
        r.status = 'UNKNOWN';
        r.statusDetail = 'No active local process is tracked for this run. The previous server may have shut down.';
      }
    }
    if (!/^[\w-]+$/.test(r.id)) continue;
    r.notes = loadLocalRunNotes(rootDir, r);
    const metricLinesFile = hubFile(rootDir, 'metrics/' + r.id + '.jsonl');
    if (fs.lstatSync(metricLinesFile, { throwIfNoEntry: false })?.isFile()) {
      const pts: MetricPoint[] = [];
      for (const l of readLocalLogTail(metricLinesFile, 60)) {
        try {
          pts.push(JSON.parse(l) as MetricPoint);
        } catch {}
      }
      if (pts.length > 0) {
        r.series = pts;
        const last = pts[pts.length - 1];
        r.metrics.trainLoss = last.trainLoss;
        r.metrics.valLoss = last.valLoss;
        r.metrics.perplexity = +Math.exp(last.valLoss).toFixed(2);
        r.metrics.tokensPerSec = last.throughput;
      }
    }
  }

  return { team, activities, presets, snapshots, runs, notesByPath };
}

function loadLocalRunNotes(rootDir: string, run: ExperimentRun): FileNote[] {
  const directory = hubFile(rootDir, 'run-notes/' + run.id);
  const notes = [...run.notes];
  if (!fs.existsSync(directory)) return notes;
  const seenIds = new Set(notes.map((item) => item.id));
  for (const file of fs.readdirSync(directory).sort()) {
    if (!/^note-[\w-]+\.json$/.test(file)) continue;
    const note = readJsonSafe<FileNote | null>(path.join(directory, file), null);
    if (note && note.id + '.json' === file && !seenIds.has(note.id)) {
      seenIds.add(note.id);
      notes.unshift(note);
    }
  }
  return notes;
}

function persistLocalRun(rootDir: string, run: ExperimentRun) {
  const { isBest: _isBest, notes: _notes, series: _series, ...record } = run;
  writeJsonSafe(hubFile(rootDir, 'runs/' + run.id + '.json'), { ...record, isBest: false, notes: [], series: [] });
}

// ---------- Local Git & Filesystem Helpers ----------

async function runExec(cmd: string, args: string[], cwd: string, trim = true): Promise<{ ok: boolean; stdout: string; stderr: string; interrupted?: boolean }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { cwd, timeout: 12000, maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, stdout: trim ? stdout.trim() : stdout, stderr: stderr.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean; signal?: string };
    return {
      ok: false,
      stdout: (e.stdout || '').trim(),
      stderr: (e.stderr || e.message || 'Command failed').trim(),
      interrupted: Boolean(e.killed || e.signal),
    };
  }
}

const workspaceGitWrites = new Set<string>();

function lockWorkspaceGitWrite(rootDir: string) {
  if (workspaceGitWrites.has(rootDir)) return;
  workspaceGitWrites.add(rootDir);
  return () => { workspaceGitWrites.delete(rootDir); };
}

function isStandaloneWorkspace(rootDir: string): boolean {
  if (process.env.GIT_DIR) return false;
  for (let dir = rootDir; ; dir = path.dirname(dir)) {
    if (fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })) return false;
    if (path.dirname(dir) === dir) return true;
  }
}

async function currentLocalBranch(rootDir: string) {
  const result = await runExec('git', ['symbolic-ref', '--quiet', 'HEAD'], rootDir);
  if (result.ok && result.stdout.startsWith('refs/heads/')) return result.stdout.slice('refs/heads/'.length);
  return isStandaloneWorkspace(rootDir) ? 'main' : null;
}

async function runLocalBranchChange(rootDir: string, args: string[]) {
  const release = lockWorkspaceGitWrite(rootDir);
  if (!release) return { ok: false, stdout: '', stderr: 'A workspace write is in progress. Try again.', busy: true };
  try {
    return await runExec('git', args, rootDir);
  } finally {
    release();
  }
}

class PushTargetError extends Error {}

const pushFailed = 'Push failed. Check the remote and branch status in your workspace terminal.';
const pushUnconfirmed = 'Push outcome is unconfirmed. Check the remote branch before retrying.';
const pushDestinationChanged = 'The branch or push destination changed. Confirm it again.';
const pullFailed = 'Pull failed. Check the remote and branch status in your workspace terminal.';
const pullUnconfirmed = 'Pull outcome is unconfirmed. Check Git status in your workspace terminal before retrying.';
const commitFailed = 'Commit failed. Check Git status in your workspace terminal before retrying.';
const commitUnconfirmed = 'Commit outcome is unconfirmed. Check your Git history before retrying.';
const commitBranchChanged = 'The branch changed. Review the files on the current branch before committing.';

async function refreshGitWorkspace(session: SessionContext) {
  try {
    if (session.mode === 'ssh') {
      if (!session.sshProcess || session.sshProcess.killed) return false;
      await refreshSshState(session);
    } else {
      await refreshLocalState(session);
    }
    broadcastState(session);
    return true;
  } catch {
    session.nextWorkspaceRefresh = 0;
    return false;
  }
}

async function finishGitSuccess(
  session: SessionContext,
  operation: 'Commit' | 'Pull' | 'Push',
  activity?: { action: string; branch: string },
) {
  const followupErrors: string[] = [];
  if (activity) {
    try {
      appendActivityLocal(session, session.state.connection.user, activity.action, activity.branch, 'code');
    } catch {
      followupErrors.push('record activity');
    }
  }
  if (!await refreshGitWorkspace(session)) followupErrors.push('refresh the workspace');
  const warning = followupErrors.length ? `${operation} succeeded, but GridHelm could not ${followupErrors.join(' or ')}.` : undefined;
  return { ok: true, state: session.state, warning };
}

async function localPushTarget(rootDir: string): Promise<GitPushTarget> {
  const branch = await runExec('git', ['symbolic-ref', '--quiet', 'HEAD'], rootDir);
  const source = branch.stdout;
  if (!branch.ok || !source.startsWith('refs/heads/')) throw new PushTargetError('Check out a branch before pushing.');
  const config = await runExec('git', ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(push:remotename)', '--', source], rootDir);
  const [remote, destination, pushRemote] = config.stdout.split('\0');
  if (!config.ok || !remote || remote === '.' || !destination?.startsWith('refs/heads/')) {
    throw new PushTargetError('Set an upstream remote branch in Git before pushing.');
  }
  if (pushRemote && pushRemote !== remote) throw new PushTargetError('This branch uses a separate push remote. Push it from a terminal.');
  const remotes = await runExec('git', ['remote'], rootDir);
  if (!remotes.ok || !remotes.stdout.split('\n').includes(remote)) throw new PushTargetError('The configured upstream remote is unavailable.');
  const endpoints = await runExec('git', ['remote', 'get-url', '--push', '--all', '--', remote], rootDir, false);
  const urls = endpoints.stdout.split('\n').filter(Boolean);
  if (!endpoints.ok || urls.length !== 1) throw new PushTargetError('GridHelm requires a remote with one push URL.');
  const endpointId = crypto.createHash('sha256').update(urls[0]).digest('hex');
  return { source, remote, destination, endpointId };
}

function listLocalFolder(rootDir: string, relDir = '.'): FolderEntry[] {
  const target = resolveWorkspacePath(rootDir, relDir);
  if (!fs.existsSync(target)) return [];
  const dirents = fs.readdirSync(target, { withFileTypes: true });
  const entries: FolderEntry[] = [];
  for (const d of dirents) {
    if (IGNORED_DIRS.has(d.name) || isProtectedSecretSegment(d.name) || d.isSymbolicLink()) continue;
    const full = path.join(target, d.name);
    try {
      const stat = fs.lstatSync(full);
      entries.push({
        name: d.name,
        path: path.relative(rootDir, full).replace(/\\/g, '/'),
        isDir: d.isDirectory(),
        mtimeMs: Math.round(stat.mtimeMs),
        sizeBytes: stat.size,
      });
    } catch {}
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

async function readLocalGitBlob(rootDir: string, spec: string): Promise<{ status: 'ok' | 'missing' | 'oversized'; stdout: string }> {
  const oidRes = await runExec('git', ['rev-parse', '--verify', '--quiet', spec], rootDir);
  if (!oidRes.ok || !/^[0-9a-f]{40,64}$/.test(oidRes.stdout)) return { status: 'missing', stdout: '' };
  const oid = oidRes.stdout;
  const typeRes = await runExec('git', ['cat-file', '-t', oid], rootDir);
  if (!typeRes.ok || typeRes.stdout !== 'blob') return { status: 'missing', stdout: '' };
  const sizeRes = await runExec('git', ['cat-file', '-s', oid], rootDir);
  if (!sizeRes.ok) return { status: 'missing', stdout: '' };
  const size = Number(sizeRes.stdout);
  if (!Number.isFinite(size)) return { status: 'missing', stdout: '' };
  if (size > MAX_EDITOR_BYTES) return { status: 'oversized', stdout: '' };
  try {
    const { stdout } = await execFileAsync('git', ['cat-file', 'blob', oid], {
      cwd: rootDir, timeout: 12000, maxBuffer: MAX_EDITOR_BYTES + 1,
    });
    return { status: 'ok', stdout };
  } catch {
    return { status: 'missing', stdout: '' };
  }
}

async function readLocalWorkspaceFile(
  rootDir: string,
  relPath: string,
  user: string,
  notesByPath = readJsonSafe<Record<string, FileNote[]>>(hubFile(rootDir, 'notes.json'), {}),
  knownConflictPaths?: string[],
): Promise<WorkspaceFile> {
  const target = resolveWorkspacePath(rootDir, relPath);
  const stat = fs.lstatSync(target);
  const content = readEditorText(target);
  if (content === undefined) throw new Error('Only regular files up to 2 MB can be opened in the editor');
  const mayConflict = knownConflictPaths === undefined || knownConflictPaths.includes(relPath);
  const [headRes, oursRes] = await Promise.all([
    readLocalGitBlob(rootDir, 'HEAD:' + relPath),
    mayConflict ? readLocalGitBlob(rootDir, ':2:' + relPath) : Promise.resolve({ status: 'missing' as const, stdout: '' }),
  ]);
  const theirsRes = oursRes.status === 'ok' ? await readLocalGitBlob(rootDir, ':3:' + relPath) : { status: 'missing' as const, stdout: '' };
  const hasConflict = oursRes.status === 'ok' && theirsRes.status === 'ok';
  const gitDir = hasConflict ? await runExec('git', ['rev-parse', '--absolute-git-dir'], rootDir) : null;
  const headUnavailable = headRes.status === 'oversized';

  return {
    path: relPath,
    name: path.basename(relPath),
    language: detectLanguage(relPath),
    content: hasConflict ? oursRes.stdout : content,
    headContent: headUnavailable ? '' : (headRes.status === 'ok' ? headRes.stdout : content),
    headUnavailable: headUnavailable || undefined,
    lastModified: nowTimeLabel(stat.mtimeMs),
    modifiedBy: user,
    modifiedAtMs: Math.round(stat.mtimeMs),
    sizeBytes: stat.size,
    hasConflict,
    rebaseConflict: gitDir?.ok ? (
      fs.existsSync(path.join(gitDir.stdout, 'rebase-merge')) ||
      fs.existsSync(path.join(gitDir.stdout, 'rebase-apply', 'rebasing'))
    ) : undefined,
    incomingContent: hasConflict ? theirsRes.stdout : undefined,
    notes: Object.hasOwn(notesByPath, relPath) ? notesByPath[relPath] : [],
  };
}

async function getLocalChangedPaths(rootDir: string) {
  const dirtyPaths: string[] = [];
  const conflictPaths: string[] = [];
  const changes = await readGitChanges(rootDir).catch(() => []);
  for (const change of changes) {
    if (isProtectedGitPath(change.path)) continue;
    if (change.status.includes('U') || change.status === 'AA' || change.status === 'DD') conflictPaths.push(change.path);
    else dirtyPaths.push(change.path);
  }
  return { dirtyPaths, conflictPaths };
}

const gitLogFormat = '--pretty=format:%H%x00%h%x00%an%x00%s%x00%cr';

function parseGitLog(stdout: string, branch: string): GitCommit[] {
  const fields = stdout.split('\0');
  const commits: GitCommit[] = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [hash, shortHash, author, message, timestamp] = fields.slice(i, i + 5);
    commits.push({ hash, shortHash, author: author || 'unknown', message, timestamp, branch });
  }
  return commits;
}

async function getLocalGitOverview(rootDir: string): Promise<{
  currentBranch: string;
  branches: string[];
  dirtyPaths: string[];
  conflictPaths: string[];
  commits: GitCommit[];
  incomingUpdate: IncomingUpdate | null;
}> {
  const [branch, brListRes, { dirtyPaths, conflictPaths }, logRes, upstreamRes] = await Promise.all([
    currentLocalBranch(rootDir),
    runExec('git', ['branch', '--format=%(refname:short)'], rootDir),
    getLocalChangedPaths(rootDir),
    runExec('git', ['log', '-z', '-n', '15', gitLogFormat], rootDir, false),
    runExec('git', ['rev-list', '--left-right', '--count', 'HEAD...@{u}'], rootDir),
  ]);
  const currentBranch = branch ?? 'HEAD';
  const branches = brListRes.ok && brListRes.stdout ? brListRes.stdout.split('\n').filter(Boolean) : [currentBranch];
  const commits = logRes.ok ? parseGitLog(logRes.stdout, currentBranch) : [];

  let incomingUpdate: IncomingUpdate | null = null;
  if (upstreamRes.ok && upstreamRes.stdout) {
    const parts = upstreamRes.stdout.split(/\s+/);
    const behind = Number(parts[1]) || 0;
    if (behind > 0) {
      const incLog = await runExec('git', ['log', '-z', 'HEAD..@{u}', '-n', '5', gitLogFormat], rootDir, false);
      const incCommits = incLog.ok ? parseGitLog(incLog.stdout, currentBranch) : [];
      if (incCommits.length > 0) {
        incomingUpdate = {
          branch: currentBranch,
          author: incCommits[0].author,
          commitsCount: behind,
          summary: `${incCommits[0].author} pushed ${behind} commit(s) to origin/${currentBranch}.`,
          commits: incCommits,
        };
      }
    }
  }

  return { currentBranch, branches, dirtyPaths, conflictPaths, commits, incomingUpdate };
}

let nvidiaSmiUnavailable = false;

async function queryLocalGpus(): Promise<GpuDevice[]> {
  if (nvidiaSmiUnavailable) return [];
  let gpus: GpuDevice[] = [];
  const smi = await runExec(
    'nvidia-smi',
    ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit', '--format=csv,noheader,nounits'],
    process.cwd()
  );
  if (!smi.ok && /ENOENT|not found|not recognized/i.test(smi.stderr)) {
    nvidiaSmiUnavailable = true;
    return [];
  }
  if (smi.ok && smi.stdout) {
    gpus = smi.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const c = line.split(',').map((s) => s.trim());
        return {
          node: 'localhost',
          index: Number(c[0]) || 0,
          model: c[1] || 'NVIDIA GPU',
          utilizationPct: Number(c[2]) || 0,
          memoryUsedGb: +(Number(c[3]) / 1024).toFixed(1),
          memoryTotalGb: +(Number(c[4]) / 1024).toFixed(1),
          tempC: Math.round(Number(c[5]) || 0),
          powerW: Math.round(Number(c[6]) || 0),
          maxPowerW: Math.round(Number(c[7]) || 300),
        };
      });
  }

  return gpus;
}

async function initWorkspaceIfEmpty(rootDir: string, user: string) {
  fs.mkdirSync(rootDir, { recursive: true });
  const existing = fs.readdirSync(rootDir).filter((n) => !n.startsWith('.'));
  if (existing.length === 0) {
    fs.mkdirSync(path.join(rootDir, 'configs'), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, 'train.py'),
      `import time\n\ndef main():\n    epochs = 5\n    for epoch in range(1, epochs + 1):\n        train_loss = round(2.4 / (epoch * 0.7 + 0.5), 4)\n        val_loss = round(train_loss + 0.08, 4)\n        print(f"Epoch {epoch}/{epochs} | train_loss={train_loss} | val_loss={val_loss} | 12000 tok/s", flush=True)\n        time.sleep(0.4)\n\nif __name__ == "__main__":\n    main()\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(rootDir, 'configs', 'model.yaml'),
      `model:\n  name: transformer-small\n  hidden_size: 768\n  num_layers: 12\ntraining:\n  batch_size: 16\n  learning_rate: 0.0002\n  epochs: 5\n`,
      'utf8'
    );
  }

  if (!fs.existsSync(path.join(rootDir, '.git'))) {
    const initialized = await runExec('git', ['init', '-b', 'main'], rootDir);
    if (!initialized.ok) throw new Error(initialized.stderr || 'Git initialization failed');
    const excludes = path.join(rootDir, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludes), { recursive: true });
    fs.appendFileSync(excludes, '\n# GridHelm workspace files\n.hub/\n.mlflow/\n.ssh/\n.aws/\n.venv/\n.env\n.env.*\n!.env.example\n*.key\n*.pem\n*.p12\n*.pfx\n', 'utf8');
    await runExec('git', ['config', 'user.name', user], rootDir);
    await runExec('git', ['config', 'user.email', `${user}@gridhelm.local`], rootDir);
    if (!existing.length) await commitReviewedPaths(rootDir, 'Initial workspace commit', ['train.py', 'configs/model.yaml']);
  }
}

async function refreshLocalState(session: SessionContext) {
  const rootDir = session.state.connection.worktreePath;
  const started = Date.now();
  const entries = listLocalFolder(rootDir, session.currentDir);
  const [git, gpus] = await Promise.all([getLocalGitOverview(rootDir), queryLocalGpus()]);
  const hub = loadLocalHubState(rootDir);

  session.state.entries = entries;
  session.state.currentBranch = git.currentBranch;
  session.state.branches = git.branches;
  session.state.dirtyPaths = git.dirtyPaths;
  session.state.conflictPaths = git.conflictPaths;
  session.state.commits = git.commits;
  session.state.incomingUpdate = git.incomingUpdate;
  session.state.team = hub.team;
  session.state.activities = hub.activities;
  session.state.presets = hub.presets;
  session.state.snapshots = hub.snapshots;
  session.state.runs = hub.runs;
  session.state.gpus = gpus;
  session.state.connection.slurmVersion = 'Local Python Runner';

  const localJobs = new Map(localJobsFor(session).map(({ job }) => [job.id, job]));
  for (const job of session.state.jobs) {
    if (job.runnerType === 'local-process' && !localJobs.has(job.id)) localJobs.set(job.id, job);
  }
  session.state.jobs = [...localJobs.values()];

  if (!session.selectedFilePath) {
    const firstFile = entries.find((e) => !e.isDir);
    if (firstFile) session.selectedFilePath = firstFile.path;
  }
  const selectedFilePath = session.selectedFilePath;
  const selectionVersion = session.fileSelectionVersion;
  if (selectedFilePath) {
    const file = await readLocalWorkspaceFile(rootDir, selectedFilePath, session.state.connection.user, hub.notesByPath, git.conflictPaths)
      .catch(() => null);
    if (session.selectedFilePath === selectedFilePath && session.fileSelectionVersion === selectionVersion) {
      session.state.activeFile = file;
    }
  }

  session.state.connection.lastSyncMs = Math.max(1, Date.now() - started);
  session.state.connection.agentRamMb = +(process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
}

async function refreshSshState(session: SessionContext) {
  if (!session.sshProcess || session.sshProcess.killed) return;
  const started = Date.now();
  const directory = session.currentDir;
  const [lsRes, gitRes, hubRes] = await Promise.all([
    callAgent(session, 'ls', { path: directory }),
    callAgent(session, 'git_overview'),
    callAgent(session, 'hub_state'),
  ]);

  if (session.currentDir === directory && Array.isArray(lsRes.entries)) {
    session.state.entries = (lsRes.entries as FolderEntry[]).filter((entry) => {
      if (typeof entry?.path !== 'string') return false;
      try {
        validateWorkspacePath(entry.path);
        return true;
      } catch {
        return false;
      }
    });
    if (!session.selectedFilePath) {
      const first = session.state.entries.find((e) => !e.isDir);
      if (first) session.selectedFilePath = first.path;
    }
  }

  if (typeof gitRes.currentBranch === 'string') session.state.currentBranch = gitRes.currentBranch;
  if (Array.isArray(gitRes.branches)) session.state.branches = gitRes.branches as string[];
  if (Array.isArray(gitRes.dirtyPaths)) {
    session.state.dirtyPaths = (gitRes.dirtyPaths as unknown[])
      .filter((entry): entry is string => typeof entry === 'string' && !isProtectedGitPath(entry));
  }
  if (Array.isArray(gitRes.conflictPaths)) {
    session.state.conflictPaths = (gitRes.conflictPaths as unknown[])
      .filter((entry): entry is string => typeof entry === 'string' && !isProtectedGitPath(entry));
  }
  if (Array.isArray(gitRes.commits)) session.state.commits = gitRes.commits as GitCommit[];

  session.state.connection.lastSyncMs = Math.max(1, Date.now() - started);

  if (Array.isArray(hubRes.team)) {
    session.state.team = hubRes.team as TeamMember[];
  }
  if (Array.isArray(hubRes.activities)) {
    session.state.activities = hubRes.activities as ActivityEvent[];
  }

  await refreshSshSelectedFile(session).catch(() => {});
}

async function refreshSshSelectedFile(session: SessionContext) {
  const filename = session.selectedFilePath;
  const selection = session.fileSelectionVersion;
  if (!filename) return;
  validateWorkspacePath(filename);
  const f = await callAgent(session, 'read_file', { path: filename });
  if (session.selectedFilePath !== filename || session.fileSelectionVersion !== selection) return;
  const headUnavailable = Boolean(f.headUnavailable);
  session.state.activeFile = {
    path: filename,
    name: path.posix.basename(filename),
    language: detectLanguage(filename),
    content: String(f.content || ''),
    headContent: headUnavailable ? '' : String(f.headContent ?? f.content ?? ''),
    headUnavailable: headUnavailable || undefined,
    lastModified: new Date(Number(f.mtimeMs) || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    modifiedBy: session.state.connection.user,
    modifiedAtMs: Number(f.mtimeMs) || Date.now(),
    sizeBytes: Number(f.sizeBytes) || 0,
    hasConflict: Boolean(f.hasConflict),
    rebaseConflict: typeof f.rebaseConflict === 'boolean' ? f.rebaseConflict : undefined,
    incomingContent: typeof f.incomingContent === 'string' ? f.incomingContent : undefined,
    notes: session.state.activeFile?.path === filename ? session.state.activeFile.notes : [],
  };
}

async function refreshSshQueue(session: SessionContext) {
  const sshProc = session.sshProcess;
  const sequence = (session.queueRefreshSequence ?? 0) + 1;
  session.queueRefreshSequence = sequence;
  const isCurrent = () => session.sshProcess === sshProc && session.queueRefreshSequence === sequence;
  const [sqRes, smiRes] = await Promise.all([
    session.state.connection.windowsWorkspace ? null : callAgent(session, 'squeue').catch(() => null),
    callAgent(session, 'nvidia_smi').catch(() => ({ gpus: [] })),
  ]);
  if (!isCurrent()) return;
  const queueObservedAt = Date.now();
  if (session.state.connection.windowsWorkspace) {
    session.state.connection.slurmAvailable = false;
  } else if (!sqRes?.available || !Array.isArray(sqRes.jobs)) {
    session.state.connection.slurmQueue = observeSlurmQueue(session.state.connection.slurmQueue, false, queueObservedAt);
  } else {
    session.state.connection.slurmAvailable = true;
    const liveJobs = sqRes.jobs as Array<Record<string, string>>;
    const previous = new Map(session.state.jobs.map((job) => [job.id, job]));
    const jobs: SlurmJob[] = liveJobs.map((j) => ({
      id: String(j.id || ''),
      name: String(j.name || 'job'),
      user: String(j.user || session.state.connection.user),
      script: 'train.py',
      partition: String(j.partition || 'gpu'),
      gpus: 0,
      gpuType: 'GPU',
      memoryGb: 0,
      timeLimit: String(j.timeLimit || '04:00:00'),
      state: schedulerState(String(j.state)),
      node: String(j.node || '—'),
      resourceLabels: slurmResourceLabels(String(j.tres || ''), Number(j.nodeCount) || 0),
      runtime: String(j.runtime || '00:00:00'),
      runtimeSeconds: 0,
      estimatedStart: String(j.estimatedStart || '—'),
      submittedAt: 'SLURM',
      snapshotId: 'live-cluster',
      mlflowRunId: '',
      runnerType: 'slurm',
      progress: null,
      logs: sameSlurmRecord(j.recordKey, previous.get(j.id)?.recordKey) ? previous.get(j.id)?.logs ?? [] : [],
      recordKey: j.recordKey || undefined,
      slurmScript: '# Managed by cluster SLURM scheduler',
    }));
    const annotationRevision = session.annotationRevision;
    const history = await callAgent(session, 'job_history', {
      activeIds: jobs.map((job) => job.id),
      liveKeys: Object.fromEntries(jobs.map((job) => [job.id, job.recordKey ?? ''])),
    }).catch(() => null);
    if (!isCurrent()) return;
    session.state.connection.slurmQueue = observeSlurmQueue(session.state.connection.slurmQueue, true, queueObservedAt);
    const annotationsCurrent = session.annotationRevision === annotationRevision;
    const records = Array.isArray(history?.records) ? history.records as ClusterJobRecord[] : [];
    const liveById = new Map(jobs.map((job) => [job.id, job]));
    if (!history) {
      for (const old of previous.values()) {
        const live = liveById.get(old.id);
        const known = { ...old, state: reconcileSlurmState(live?.state, undefined, old.state) };
        if (live && old.snapshotId !== 'live-cluster' && sameSlurmRecord(live.recordKey, old.recordKey)) {
          Object.assign(live, known, { runtime: live.runtime, node: live.node });
        }
        else if (!live) jobs.push(known);
      }
      session.state.jobs = jobs;
      session.state.runs = session.state.runs.filter((run) => {
        const live = liveById.get(run.jobId);
        return !live || sameSlurmRecord(live.recordKey, previous.get(run.jobId)?.recordKey);
      });
      return;
    }
    const matchingRecords = records.filter((record) => {
      const live = liveById.get(record.id);
      return !live || sameSlurmRecord(live.recordKey, record.recordKey);
    });
    for (const record of matchingRecords) {
      const live = liveById.get(record.id);
      const before = previous.get(record.id);
      const sameRecord = sameSlurmRecord(before?.recordKey, record.recordKey) ||
        (!live && !before?.recordKey && !record.recordKey && before?.snapshotId === record.snapshotId);
      const old = sameRecord ? before : undefined;
      const state = reconcileSlurmState(live?.state, record.state, old?.state);
      const runtime = live?.runtime ?? record.runtime ?? old?.runtime ?? '00:00:00';
      const job: SlurmJob = {
        id: record.id, name: record.name, user: record.user, partition: record.partition, submittedAt: record.submittedAt,
        script: record.shared ? '' : record.script ?? '',
        gpus: record.gpus ?? live?.gpus ?? 0,
        gpuType: record.gpuType ?? live?.gpuType ?? '—',
        memoryGb: record.memoryGb ?? live?.memoryGb ?? 0,
        timeLimit: record.timeLimit ?? live?.timeLimit ?? '—',
        snapshotId: record.shared ? 'live-cluster' : record.snapshotId ?? 'live-cluster',
        slurmScript: record.shared ? '' : redactJobText(record.slurmScript ?? ''),
        retryable: !record.shared && record.executionVersion === 2 && Boolean(record.recordKey),
        arrayJob: record.arrayJob,
        recordKey: record.recordKey,
        state, runtime, runnerType: 'slurm', runtimeSeconds: 0, node: live?.node ?? '—', resourceLabels: live?.resourceLabels,
        estimatedStart: live?.estimatedStart ?? '—', mlflowRunId: '', progress: null,
        logs: record.shared ? [] : old?.logs ?? [],
        failureReason: state === 'FAILED' ? record.state ?? old?.failureReason : undefined,
      };
      if (live) Object.assign(live, job);
      else jobs.push(job);
    }
    session.state.jobs = jobs;
    const jobsById = new Map(jobs.map((entry) => [entry.id, entry]));
    if (session.sshLogCursors?.size) {
      const validKeys = new Set(jobs.map((entry) => entry.recordKey ?? entry.id + ':' + entry.snapshotId));
      for (const key of session.sshLogCursors.keys()) {
        if (!validKeys.has(key)) session.sshLogCursors.delete(key);
      }
    }
    const owned = matchingRecords.filter((record) => !record.shared && record.snapshot?.id && record.snapshotId);
    session.state.snapshots = [...new Map(owned.map((record) => [record.snapshotId, record.snapshot!])).values()];
    const previousRuns = new Map(session.state.runs.map((run) => [run.id, run]));
    session.state.runs = owned.map((record) => {
      const id = 'slurm-' + record.id;
      const job = jobsById.get(record.id);
      const oldJob = previous.get(record.id);
      const previousRun = sameSlurmRecord(oldJob?.recordKey, record.recordKey) ||
        (!oldJob?.recordKey && !record.recordKey && oldJob?.snapshotId === record.snapshotId) ? previousRuns.get(id) : undefined;
      const status = job?.state === 'COMPLETED' ? 'FINISHED'
        : job?.state === 'FAILED' || job?.state === 'CANCELLED' ? 'FAILED' : job?.state ?? 'UNKNOWN';
      if (job && (status === 'FINISHED' || status === 'FAILED') &&
          (!previousRun || (previousRun.status !== 'FINISHED' && previousRun.status !== 'FAILED')) &&
          (previousRun || record.id === session.focusedJobId)) {
        queueFinalSshLog(session, job);
      }
      return {
        id, name: record.name, jobId: record.id, snapshotId: record.snapshotId!, recordKey: record.recordKey, user: record.user,
        status, startedAt: record.submittedAt, duration: job?.runtime || '00:00:00', statusDetail: previousRun?.statusDetail,
        isBest: ((annotationsCurrent || !previousRun) ? record.isBest : previousRun.isBest) ?? false,
        notes: ((annotationsCurrent || !previousRun) ? record.notes : previousRun.notes) ?? [],
        params: { script: record.script ?? '', partition: record.partition, gpus: record.gpus ?? 0, mem_gb: record.memoryGb ?? 0 },
        metrics: previousRun?.metrics ?? { valLoss: 0, trainLoss: 0, perplexity: 0, tokensPerSec: 0 },
        series: previousRun?.series ?? [], artifacts: previousRun?.artifacts ?? [],
      };
    });
  }

  if (Array.isArray(smiRes.gpus)) {
    session.state.gpus = (smiRes.gpus as Array<Record<string, unknown>>).map((g) => ({
      node: session.state.connection.host,
      index: Number(g.index) || 0,
      model: String(g.model || 'GPU'),
      utilizationPct: Number(g.utilizationPct) || 0,
      memoryUsedGb: Number(g.memoryUsedGb) || 0,
      memoryTotalGb: Number(g.memoryTotalGb) || 80,
      tempC: Number(g.tempC) || 0,
      powerW: Number(g.powerW) || 0,
      maxPowerW: Number(g.maxPowerW) || 400,
    }));
  }

}

function queueFinalSshLog(session: SessionContext, job: SlurmJob) {
  if (job.arrayJob || job.snapshotId === 'live-cluster') return;
  const key = job.recordKey ?? job.id + ':' + job.snapshotId;
  const queue = session.sshFinalLogs ??= new Map();
  if (queue.get(job.id)?.key !== key) {
    queue.set(job.id, { key, failures: 0, retryAt: 0 });
  }
}

async function refreshSshLog(session: SessionContext, jobId = session.focusedJobId, final = false) {
  const before = session.state.jobs.find((entry) => entry.id === jobId);
  const snapshotId = before?.snapshotId;
  if (!jobId || !snapshotId || snapshotId === 'live-cluster' || before.arrayJob) return;
  const cursors = session.sshLogCursors ??= new Map();
  const cursorKey = before.recordKey ?? jobId + ':' + snapshotId;
  const pending = session.sshLogsPending ??= new Set();
  if (pending.has(cursorKey)) return;
  pending.add(cursorKey);
  const result = await callAgent(session, 'tail_log', { jobId, recordKey: before.recordKey, cursor: cursors.get(cursorKey), final })
    .finally(() => pending.delete(cursorKey));
  const job = session.state.jobs.find((entry) => entry.id === jobId && entry.snapshotId === snapshotId && entry.recordKey === before.recordKey);
  if (!job) return;
  if (!Array.isArray(result.lines) || (final && typeof result.hasMore !== 'boolean')) {
    throw new Error('The SSH agent returned an invalid log response.');
  }
  job.logs = result.lines.filter((line): line is string => typeof line === 'string').slice(-200).map(formatJobLogLine);
  const cursor = result.cursor as SshLogCursor | null | undefined;
  if (cursor && typeof cursor.file === 'string' && Number.isSafeInteger(cursor.offset)) cursors.set(cursorKey, cursor);
  const run = session.state.runs.find((entry) => entry.jobId === jobId);
  if (!run) return;
  if (final && result.hasMore === false) delete run.statusDetail;
  if (Array.isArray(result.appendedLines)) {
    for (const line of result.appendedLines) if (typeof line === 'string') parseMetricsFromLogLine(formatJobLogLine(line), run);
  }
  run.artifacts = job.logs.length ? [{
    name: 'slurm-' + job.id + '.out', type: 'log', size: 'Tail preview', preview: job.logs.slice(-25).join('\n'),
  }] : [];
  return result.hasMore === true;
}

function connectSsh(session: SessionContext): Promise<void> {
  if (session.connectionPending) return session.connectionPending;
  if (session.sshProcess && session.state.connection.sshConnected) return Promise.resolve();
  session.connectionPending = (async () => {
    delete session.state.connection.sshError;
    if (!session.sshArgs) throw new Error('SSH connection settings are unavailable');
    const reuseMaster = process.env.GRIDHELM_SSH_REUSE_MASTER === '1';
    const [target] = session.sshArgs.slice(-2);
    if (reuseMaster) {
      const options = await runExec('ssh', [...session.sshArgs.slice(0, -2), '-G', target], process.cwd());
      const socket = /^controlpath (.+)$/m.exec(options.stdout)?.[1]?.trimEnd();
      if (!options.ok || !socket || socket === 'none') {
        session.state.connection.sshError = 'Set a ControlPath for this SSH target in your OpenSSH config.';
        throw new Error(session.state.connection.sshError);
      }
      const checked = await runExec('ssh', ['-F', 'none', '-S', socket, '-O', 'check', target], process.cwd());
      if (!checked.ok) {
        session.state.connection.sshError = 'Start the SSH master in your terminal, complete sign-in, and reconnect GridHelm.';
        throw new Error(session.state.connection.sshError);
      }
      session.sshMasterSocket = socket;
    }
    const child = spawn('ssh', [
      '-S', session.sshMasterSocket ?? 'none', '-o', 'ControlMaster=no', '-o', 'ClearAllForwardings=yes', ...session.sshArgs,
    ], { shell: false });
    session.sshProcess = child;
    let wasConnected = false;
    let stderr = '';
    const disconnected = (message: string) => {
      if (session.sshProcess !== child) return;
      void closeSshProcesses(session)?.catch(() => {});
      session.state.connection.sshConnected = false;
      session.state.connection.slurmQueue = observeSlurmQueue(session.state.connection.slurmQueue, false, Date.now());
      session.state.connection.sshError = message;
      broadcastState(session);
    };
    child.on('error', (error: NodeJS.ErrnoException) => disconnected(error.code === 'ENOENT'
      ? 'OpenSSH was not found. Install the SSH client and try again.' : sshAgentUnavailable));
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') disconnected(sshConnectionMessage(stderr, wasConnected));
    });
    child.on('close', () => disconnected(sshConnectionMessage(stderr, wasConnected)));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (session.sshProcess !== child) return;
      session.sshBuffer += chunk;
      if (session.sshBuffer.length > 16 * 1024 * 1024) {
        disconnected('The SSH agent response was too large. Reconnect to resume cluster updates.');
        return;
      }
      const lines = session.sshBuffer.split('\n');
      session.sshBuffer = lines.pop() ?? '';
      for (const line of lines) {
        try {
          const response = JSON.parse(line);
          const pending = session.pendingRpc.get(response.id);
          if (!pending) continue;
          clearTimeout(pending.timer);
          session.pendingRpc.delete(response.id);
          if (response.error) pending.reject(new Error(response.error));
          else pending.resolve(response.result);
        } catch {}
      }
    });
    try {
      const ping = await callAgent(session, 'ping');
      if (ping.protocolVersion !== CLUSTER_AGENT_PROTOCOL || (session.state.connection.windowsWorkspace && ping.windowsWorkspace !== true)) {
        disconnected(AGENT_UPGRADE_REQUIRED);
        throw new Error(AGENT_UPGRADE_REQUIRED);
      }
      session.state.connection.agentPid = Number(ping.pid) || 0;
      session.state.connection.agentRamMb = Number(ping.ramMb) || 0;
      session.state.connection.slurmAvailable = Boolean(ping.slurmAvailable);
      session.state.connection.slurmVersion = String(ping.slurmVersion || 'slurm');
      await callAgent(session, 'presence', { user: session.state.connection.user, panel: 'code', target: 'Workspace root' }).catch(() => {});
      await refreshSshState(session);
      if (session.sshProcess !== child) throw new Error(sshAgentUnavailable);
      wasConnected = true;
      session.state.connection.sshConnected = true;
      delete session.state.connection.sshError;
      session.nextQueueRefresh = 0;
      session.nextWorkspaceRefresh = Date.now() + 15000;
    } catch {
      disconnected(sshConnectionMessage(stderr));
      throw new Error(session.state.connection.sshError || sshAgentUnavailable);
    }
  })().finally(() => { session.connectionPending = undefined; });
  return session.connectionPending;
}

async function pollSsh(session: SessionContext) {
  if (session.sshRefreshPending || !session.visibleSseClients.size) return;
  session.sshRefreshPending = true;
  try {
    const now = Date.now();
    if (!session.sshProcess) {
      if (now < (session.nextSshRetry ?? 0)) return;
      session.nextSshRetry = now + 10000;
      await connectSsh(session);
    }
    if (!session.state.connection.sshConnected) return;
    const refreshWorkspace = now >= (session.nextWorkspaceRefresh ?? 0);
    const refreshQueue = now >= (session.nextQueueRefresh ?? 0);
    if (session.state.jobs.some((job) => job.id === session.focusedJobId && job.state === 'RUNNING')) {
      await refreshSshLog(session).catch(() => {});
    }
    if (session.focusedJobId && (refreshWorkspace || refreshQueue)) broadcastState(session);
    if (refreshWorkspace && session.visibleSseClients.size) {
      session.nextWorkspaceRefresh = now + 15000;
      await refreshSshState(session).catch(() => {});
    }
    if (refreshQueue && session.visibleSseClients.size) {
      await refreshSshQueue(session).catch(() => {});
      const active = session.state.jobs.some((job) => job.state === 'RUNNING' || job.state === 'PENDING');
      session.queuePollDelay = session.state.connection.slurmQueue?.status === 'fresh'
        ? active ? 15000 : 60000
        : Math.min(300000, Math.max(60000, (session.queuePollDelay ?? 15000) * 2));
      session.nextQueueRefresh = Date.now() + session.queuePollDelay;
      for (const run of session.state.runs.filter((run) => run.status === 'RUNNING').slice(0, 4)) {
        if (!session.visibleSseClients.size) break;
        if (run.jobId !== session.focusedJobId) await refreshSshLog(session, run.jobId).catch(() => {});
      }
    }
    if (session.visibleSseClients.size && session.sshFinalLogs) {
      for (const [jobId, entry] of session.sshFinalLogs) {
        const { key, failures, retryAt } = entry;
        if (retryAt > Date.now() || session.sshLogsPending?.has(key)) continue;
        session.sshFinalLogs.delete(jobId);
        const job = session.state.jobs.find((entry) => entry.id === jobId);
        if (!job || (job.recordKey ?? jobId + ':' + job.snapshotId) !== key) continue;
        try {
          if (await refreshSshLog(session, jobId, true)) {
            session.sshFinalLogs.set(jobId, { key, failures: 0, retryAt: 0 });
          }
        } catch {
          const retry = retrySlurmLogRead(failures, Date.now());
          if (retry) session.sshFinalLogs.set(jobId, { key, ...retry });
          else {
            const run = session.state.runs.find((entry) => entry.jobId === jobId && entry.recordKey === job.recordKey);
            if (run) run.statusDetail = 'Final log read failed. Select this job again to retry or read the original log over SSH.';
          }
        }
        break;
      }
    }
    broadcastState(session);
  } catch {
    // Connection status is updated by connectSsh.
  } finally {
    session.sshRefreshPending = false;
  }
}

function redactJobText(text: string) {
  const plain = text.replace(/\x1b\[[\d;]*m/g, '');
  const redacted = plain
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted-private-key]')
    .replace(/(?<![\w-])(["']?(?:[\w-]{0,80}(?:TOKEN|PASSWORD|PASSWD|SECRET|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|DATABASE[_-]?URL|CONNECTION[_-]?STRING|COOKIE)[\w-]{0,80}|AUTHORIZATION)["']?[ \t]*[:=][ \t]*)(?:"(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|(?:Bearer|Basic)[ \t]+\S+|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/([^:@\s/]+):([^@\s/]+)@/gi, (m, _u, _p) => m.replace(/:[^@\s/]+@/, ':[redacted]@'))
    .replace(/\b(?:hf_[a-z0-9]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[a-z0-9]{16,}|sk-(?:proj-|ant-)?[a-zA-Z0-9_-]{20,}|(?:sk|rk)_live_[a-zA-Z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, '[redacted]');
  return redacted === plain ? text : redacted;
}

function formatJobLogLine(raw: string) {
  if (raw.length > 65536) return '[long log line omitted]';
  const frames = raw.replace(/\r+$/, '').split('\r');
  const line = frames.at(-1) ?? '';
  return redactJobText(line.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[\d;?]*[A-Za-ln-z]/g, ''))
    .replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g, '').slice(0, 4096);
}

function parseMetricsFromLogLine(line: string, run: ExperimentRun, rootDir?: string) {
  line = line.replace(/\x1b\[[\d;]*m/g, '');
  const trainMatch = line.match(/train_loss\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/i);
  const valMatch = line.match(/val_loss\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/i);
  const lossMatch = !trainMatch ? line.match(/\bloss\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/i) : null;
  const tokMatch = line.match(/([0-9,]+)\s*tok\/s/i);
  const epochMatch = line.match(/Epoch\s+(\d+)\/(\d+)/i);

  if (trainMatch || valMatch || lossMatch) {
    const tLoss = trainMatch ? Number(trainMatch[1]) : lossMatch ? Number(lossMatch[1]) : run.metrics.trainLoss;
    const vLoss = valMatch ? Number(valMatch[1]) : tLoss;
    const tput = tokMatch ? Number(tokMatch[1].replace(/,/g, '')) : run.metrics.tokensPerSec;
    const step = epochMatch ? Number(epochMatch[1]) * 100 : (run.series[run.series.length - 1]?.step || 0) + 100;
    const pt: MetricPoint = {
      step,
      trainLoss: tLoss,
      valLoss: vLoss,
      lr: 0.0002,
      throughput: tput,
    };
    run.metrics.trainLoss = tLoss;
    run.metrics.valLoss = vLoss;
    run.metrics.perplexity = +Math.exp(vLoss).toFixed(2);
    if (tput > 0) run.metrics.tokensPerSec = tput;
    run.series.push(pt);
    if (run.series.length > 60) run.series.shift();

    if (rootDir) {
      appendFileSafe(hubFile(rootDir, 'metrics/' + run.id + '.jsonl'), JSON.stringify(pt) + '\n');
    }
  }
}

function createLocalRunDirectory(rootDir: string, snapDir: string): string {
  const manifest = prepareLocalSnapshot(snapDir);
  const parent = hubFile(rootDir, 'run-work');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const runDirectory = fs.mkdtempSync(path.join(parent, 'job-'));
  try {
    copyLocalSnapshot(snapDir, runDirectory, manifest);
  } catch (error) {
    removeLocalCopy(parent, path.basename(runDirectory));
    throw error;
  }
  return runDirectory;
}

const LOCAL_COPY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function pruneLocalWorkingCopies(rootDir: string, user: string) {
  const index = hubFile(rootDir, 'run-retention');
  const parent = hubFile(rootDir, 'run-work');
  if (!fs.existsSync(index) || !fs.existsSync(parent)) return;
  const active = localJobsByWorkspace.get(rootDir);
  const activeDirs = new Set([...(active?.values() ?? [])].map((record) => path.basename(record.runDirectory)));
  const cutoff = Date.now() - LOCAL_COPY_RETENTION_MS;
  for (const file of fs.readdirSync(index)) {
    if (!/^job-[a-zA-Z0-9]{6}\.json$/.test(file)) continue;
    const metadata = path.join(index, file);
    try {
      const marker = readJsonSafe<{ owner: string; runId: string; jobId: string; completedAt: number } | null>(metadata, null);
      if (!marker || marker.owner !== user || !/^run-[\w-]+$/.test(marker.runId) ||
          !Number.isFinite(marker.completedAt) || marker.completedAt > cutoff || active?.has(marker.jobId)) continue;
      const entry = file.slice(0, -5);
      if (activeDirs.has(entry)) continue;
      const runFile = hubFile(rootDir, 'runs/' + marker.runId + '.json');
      const uid = process.getuid?.();
      if (uid !== undefined && [metadata, runFile, path.join(parent, entry)].some((filename) => {
        const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
        return !stat || stat.uid !== uid || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0;
      })) continue;
      const run = readJsonSafe<ExperimentRun | null>(runFile, null);
      if (!run || run.user !== user || run.jobId !== marker.jobId || !['FINISHED', 'FAILED'].includes(run.status)) continue;
      if (removeLocalCopy(parent, entry)) fs.rmSync(metadata);
    } catch {
      // A concurrently removed or inaccessible working copy does not block submissions.
    }
  }
}

const SAFE_LOCAL_ENV_EXACT = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TMPDIR', 'TEMP', 'TMP',
  'USERPROFILE', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR', 'NUMBER_OF_PROCESSORS',
  'VIRTUAL_ENV', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONIOENCODING', 'PYTHONUTF8',
  'OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'NUMEXPR_NUM_THREADS',
  'TORCH_HOME', 'HF_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
]);
const SAFE_LOCAL_ENV_PREFIX = /^(?:LC_|CONDA_|CUDA_|NCCL_|PYTORCH_|MLFLOW_TRACKING_|MLFLOW_ALLOW_)/;

function safeLocalJobEnv(rootDir: string, job: SlurmJob, runId: string, runDirectory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (SAFE_LOCAL_ENV_EXACT.has(key) || SAFE_LOCAL_ENV_PREFIX.test(key))) {
      env[key] = value;
    }
  }
  env.GRIDHELM_SNAPSHOT = job.snapshotId;
  env.GRIDHELM_RUN_ID = runId;
  env.GRIDHELM_WORKSPACE = rootDir;
  env.GRIDHELM_RUN_DIRECTORY = runDirectory;
  env.MLFLOW_TRACKING_URI = process.env.MLFLOW_TRACKING_URI || pathToFileURL(path.join(rootDir, '.mlflow')).href;
  env.MLFLOW_ALLOW_FILE_STORE = process.env.MLFLOW_ALLOW_FILE_STORE || 'true';
  return env;
}

function launchLocalSubprocessJob(session: SessionContext, job: SlurmJob, snapDir: string, runId: string) {
  const rootDir = session.state.connection.worktreePath;
  const submittedByToken = session.token;
  const runRecord = session.state.runs.find((run) => run.id === runId);
  const startedAtMs = Date.now();
  const findActiveSession = () => {
    const direct = sessions.get(submittedByToken);
    if (direct) return direct;
    for (const candidate of sessions.values()) {
      if (candidate.mode === 'local' && candidate.state.connection.worktreePath === rootDir && candidate.state.connection.user === job.user) {
        return candidate;
      }
    }
    return undefined;
  };
  let finished = false;
  let metricWriteFailed = false;
  let runDirectory: string | undefined;

  const handleLines = (lines: string[]) => {
    if (finished) return;
    const run = runRecord;
    for (const raw of lines) {
      const line = formatJobLogLine(raw);
      if (!line) continue;
      job.logs.push(line);
      if (job.logs.length > 200) job.logs.shift();
      if (run) {
        try {
          parseMetricsFromLogLine(line, run, rootDir);
        } catch {
          if (!metricWriteFailed) job.logs.push('[Error] Could not store local job metrics.');
          metricWriteFailed = true;
        }
      }
      const epochMatch = line.match(/Epoch\s+(\d+)\/(\d+)/i);
      if (epochMatch) {
        const cur = Number(epochMatch[1]);
        const tot = Number(epochMatch[2]);
        const elapsed = Math.max(1, (Date.now() - startedAtMs) / 1000);
        const perUnit = elapsed / Math.max(1, cur);
        const rem = Math.max(0, Math.round((tot - cur) * perUnit));
        job.progress = {
          current: cur,
          total: tot,
          label: `Epoch ${cur}/${tot}`,
          eta: cur >= tot ? 'Done' : formatDuration(rem),
        };
      }
    }
    publishLocalJob(rootDir, job, run);
  };

  const finish = (code: number | null, signal: NodeJS.Signals | null, error?: string) => {
    if (finished) return;
    finished = true;
    const workspaceJobs = localJobsByWorkspace.get(rootDir);
    const record = workspaceJobs?.get(job.id);
    if (record?.stopTimer) clearTimeout(record.stopTimer);
    workspaceJobs?.delete(job.id);
    if (workspaceJobs?.size === 0) localJobsByWorkspace.delete(rootDir);
    const run = runRecord;
    if (!run) return;
    const totalSec = Math.max(1, Math.round((Date.now() - startedAtMs) / 1000));
    job.runtimeSeconds = totalSec;
    job.runtime = formatDuration(totalSec);
    run.duration = job.runtime;

    if (record?.cancellationRequested || signal === 'SIGTERM' || signal === 'SIGKILL') {
      job.state = 'CANCELLED';
      job.estimatedStart = 'Cancelled';
      run.status = 'FAILED';
    } else if (code === 0) {
      job.state = 'COMPLETED';
      job.estimatedStart = 'Completed';
      run.status = 'FINISHED';
    } else {
      job.state = 'FAILED';
      job.estimatedStart = error ? 'Could not start' : 'Exited (' + code + ')';
      job.failureReason = redactJobText(error ?? ('Process exited with code ' + code));
      job.logs.push('[Error] ' + job.failureReason);
      run.status = 'FAILED';
    }

    run.artifacts = [
      {
        name: 'stdout_tail.log',
        type: 'log',
        size: `${Math.max(1, Math.round(job.logs.join('\n').length / 1024))} KB`,
        preview: job.logs.slice(-25).join('\n') || '(no output)',
      },
      ...run.artifacts.filter((a) => a.name !== 'stdout_tail.log'),
    ];
    try {
      persistLocalRun(rootDir, run);
      if (runDirectory) {
        writeJsonSafe(hubFile(rootDir, 'run-retention/' + path.basename(runDirectory) + '.json'), {
          owner: run.user, jobId: job.id, runId, completedAt: Date.now(),
        });
      }
      const activeSession = findActiveSession();
      if (job.state !== 'CANCELLED' && activeSession) {
        appendActivityLocal(activeSession, job.user, job.state === 'COMPLETED' ? 'completed job' : 'job failed',
          '#' + job.id + ' (' + job.name + ')', 'jobs', job.id);
      }
    } catch {
      job.logs.push('[Error] Could not store the local job result.');
    }
    publishLocalJob(rootDir, job, run, true);
  };

  let scriptAbs: string;
  try {
    pruneLocalWorkingCopies(rootDir, job.user);
    runDirectory = createLocalRunDirectory(rootDir, snapDir);
    scriptAbs = resolveWorkspacePath(runDirectory, job.script);
    if (!fs.lstatSync(scriptAbs).isFile()) throw new Error('The snapshot entrypoint is not a regular file.');
  } catch (error) {
    finish(null, null, error instanceof Error ? error.message : 'Could not prepare the job working copy.');
    return;
  }

  const candidates = process.platform === 'win32' ? [['python'], ['python3'], ['py', '-3']] : [['python3'], ['python']];
  const tryPython = (attempt: number) => {
    const candidate = candidates[attempt];
    if (!candidate) {
      finish(null, null, 'Python 3 was not found on PATH.');
      return;
    }
    const [executable, ...args] = candidate;
    const proc = spawn(executable, [...args, '-u', scriptAbs], {
      cwd: runDirectory,
      shell: false,
      windowsHide: true,
      env: safeLocalJobEnv(rootDir, job, runId, runDirectory!),
    });
    let workspaceJobs = localJobsByWorkspace.get(rootDir);
    if (!workspaceJobs) {
      workspaceJobs = new Map();
      localJobsByWorkspace.set(rootDir, workspaceJobs);
    }
    const record = { proc, job, runDirectory: runDirectory!, startedAtMs, submittedBy: submittedByToken, cancellationRequested: false };
    workspaceJobs.set(job.id, record);
    publishLocalJob(rootDir, job, runRecord, true);
    let startupFailed = false;
    proc.once('spawn', () => job.logs.push('Working copy: ' + runDirectory));
    for (const stream of [proc.stdout, proc.stderr]) {
      let pending = '';
      let longLine = false;
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        const lines = (pending + chunk).split(/\r?\n/);
        pending = lines.pop()!;
        if (longLine && lines.length) {
          lines[0] = '[long log line omitted]';
          longLine = false;
        }
        if (pending.length > 65536) {
          const overwrite = pending.lastIndexOf('\r', pending.length - 2);
          pending = overwrite >= 0 ? pending.slice(overwrite + 1) : '';
          longLine = overwrite < 0 || pending.length > 65536;
          if (longLine) pending = '';
        }
        handleLines(lines);
      });
      stream.once('end', () => handleLines([longLine ? '[long log line omitted]' : pending]));
    }
    proc.once('error', (error: NodeJS.ErrnoException) => {
      if (proc.pid === undefined && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        startupFailed = true;
        if (!record.cancellationRequested) tryPython(attempt + 1);
        else finish(null, 'SIGTERM');
      } else {
        finish(null, null, error.message);
      }
    });
    proc.once('close', (code, signal) => {
      if (!startupFailed) finish(code, signal);
    });
  };
  tryPython(0);
}

function analyzeSlurmFailure(
  job: SlurmJob | undefined,
  question: string
): { category: string; analysis: string } {
  const logText = (job?.logs || []).join('\n');
  const qLower = question.toLowerCase();

  if (
    logText.includes('OutOfMemoryError') ||
    logText.includes('CUDA out of memory') ||
    qLower.includes('oom') ||
    qLower.includes('memory')
  ) {
    const allocMatch = logText.match(/Tried to allocate ([0-9.]+ [GM]iB)/i);
    const allocNote = allocMatch ? ` (failed allocating ${allocMatch[1]})` : '';
    return {
      category: 'CUDA Out of Memory',
      analysis: [
        `1. Plain-English Cause: GPU VRAM was exhausted during forward/backward activation storage${allocNote}.`,
        `2. Immediate Fix: Halve per-GPU batch_size and double grad_accum or enable gradient checkpointing and bf16 mixed precision.`,
        `3. Scheduler option: Use "Clone" to adjust the job resources, if supported by your cluster.`,
      ].join('\n\n'),
    };
  }

  if (
    logText.includes('TIME LIMIT') ||
    job?.failureReason?.toLowerCase().includes('time limit') ||
    qLower.includes('time')
  ) {
    return {
      category: 'SLURM Time Limit Reached',
      analysis: [
        `1. Plain-English Cause: The scheduler stopped Job #${job?.id || ''} because runtime exceeded the requested wallclock limit (${job?.timeLimit || '04:00:00'}).`,
        `2. Immediate Fix: Click "Clone" and increase --time, and pass your latest checkpoint path to resume cleanly.`,
      ].join('\n\n'),
    };
  }

  if (logText.includes('ModuleNotFoundError') || logText.includes('ImportError')) {
    const modMatch = logText.match(/No module named ['"]([^'"]+)['"]/);
    return {
      category: 'Missing Python Dependency',
      analysis: [
        `1. Plain-English Cause: Python could not import ${modMatch ? `"${modMatch[1]}"` : 'a required module'} in this environment.`,
        `2. Immediate Fix: Activate your cluster virtualenv/conda env inside the SLURM script before running ${job?.script || 'your script'}.`,
      ].join('\n\n'),
    };
  }

  if (logText.includes('SyntaxError') || logText.includes('IndentationError')) {
    return {
      category: 'Python Syntax Error',
      analysis: [
        `1. Plain-English Cause: ${job?.script || 'The script'} failed parsing before execution started.`,
        `2. Immediate Fix: Inspect the line referenced in Live Logs, fix it in the Code panel, and resubmit a fresh snapshot.`,
      ].join('\n\n'),
    };
  }

  if (job?.state === 'CANCELLED' || logText.includes('CANCELLED') || qLower.includes('cancel')) {
    return {
      category: 'Cancelled by User or Scheduler',
      analysis: [
        `1. Plain-English Cause: Job #${job?.id || ''} was terminated manually or preempted by the scheduler.`,
        `2. Immediate Fix: Click "Resubmit" to requeue the exact frozen snapshot ${job?.snapshotId || ''}.`,
      ].join('\n\n'),
    };
  }

  if (logText.includes('NCCL') || qLower.includes('nccl') || qLower.includes('hang')) {
    return {
      category: 'Multi-GPU NCCL Communication Error',
      analysis: [
        `1. Plain-English Cause: Distributed GPU ranks lost synchronization or timed out on a collective operation.`,
        `2. Immediate Fix: Add "export TORCH_NCCL_ASYNC_ERROR_HANDLING=1" to your SLURM script so deadlocked ranks fail fast.`,
      ].join('\n\n'),
    };
  }

  if (job?.state === 'PENDING') {
    return {
      category: 'Queued in Scheduler',
      analysis: [
        `1. Queue Status: Job #${job.id} is waiting for ${job.gpus}x ${job.gpuType} on ${job.partition} (${job.estimatedStart}).`,
      ].join('\n\n'),
    };
  }

  return {
    category: job ? `Job #${job.id} Diagnostics` : 'Cluster Diagnostics',
    analysis: [
      `1. Status Summary: ${job ? `Job #${job.id} (${job.name}) is ${job.state} on ${job.node} using snapshot ${job.snapshotId}.` : 'Workspace connected.'}`,
      `2. Last Output: ${job?.logs.slice(-3).join(' | ') || 'No errors detected in logs.'}`,
    ].join('\n\n'),
  };
}

// ---------- Public Agent Download & Auth Endpoints ----------

app.get('/api/cluster/agent.py', (_req, res) => {
  res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="cluster_agent.py"');
  res.send(CLUSTER_AGENT_PY);
});

post('/api/auth/login', async (req, res) => {
  const key = req.get('X-GridHelm-Launch-Key') || '';
  if (!/^[a-f0-9]{64}$/.test(key) || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(launchKey))) {
    res.status(403).json({ error: 'Open the GridHelm link printed in your terminal, then try again.' });
    return;
  }
  if (sessions.size >= MAX_SESSIONS) {
    res.status(429).json({ error: 'Too many active sessions. Log out of an existing session and try again.' });
    return;
  }
  const { mode, user, host, port, jumpHost, workspacePath, initIfEmpty } = req.body ?? {};
  if (mode !== 'ssh' && mode !== 'local') {
    res.status(400).json({ error: 'Connection mode must be "ssh" or "local".' });
    return;
  }
  if (typeof user !== 'string' || !SAFE_USER_RE.test(user.trim())) {
    res.status(400).json({ error: 'Valid username is required (letters, numbers, ., _, -).' });
    return;
  }
  const sshWorkspace = mode === 'ssh' && typeof workspacePath === 'string' ? parseSshWorkspace(workspacePath.trim()) : null;
  if (typeof workspacePath !== 'string' || !workspacePath.trim() || workspacePath.includes('\0') ||
      (mode === 'ssh' && !sshWorkspace) ||
      (mode === 'local' && /^[\\/]{2}/.test(workspacePath.trim()))) {
    res.status(400).json({ error: 'Valid workspace path is required.' });
    return;
  }

  const cleanUser = user.trim();
  const cleanWorkspace = workspacePath.trim();
  const token = crypto.randomBytes(32).toString('hex');

  const emptyState: ClusterState = {
    connection: {
      mode,
      host: mode === 'ssh' ? String(host || '') : 'localhost',
      user: cleanUser,
      worktreePath: cleanWorkspace,
      windowsWorkspace: sshWorkspace?.windows,
      sshConnected: true,
      agentPid: process.pid,
      agentRamMb: +(process.memoryUsage().rss / (1024 * 1024)).toFixed(1),
      mlflowTunnelOpen: false,
      mlflowLocalUrl: 'http://127.0.0.1:5000',
      slurmAvailable: false,
      slurmVersion: 'Detecting...',
      lastSyncMs: 0,
    },
    currentBranch: 'main',
    branches: ['main'],
    editMode: 'browser',
    entries: [],
    dirtyPaths: [],
    conflictPaths: [],
    activeFile: null,
    commits: [],
    incomingUpdate: null,
    snapshots: [],
    jobs: [],
    presets: [],
    gpus: [],
    runs: [],
    team: [],
    activities: [],
  };

  const session: SessionContext = {
    token,
    mode,
    state: emptyState,
    currentDir: '.',
    selectedFilePath: null,
    sseClients: new Set(),
    visibleSseClients: new Set(),
    sshProcess: null,
    mlflowTunnel: null,
    sshBuffer: '',
    rpcSeq: 0,
    pendingRpc: new Map(),
    activeRequests: 0,
    lastActiveAt: Date.now(),
    pollTimer: null,
  };

  if (mode === 'local') {
    const absRoot = path.resolve(cleanWorkspace);
    if (!isAllowedLocalRoot(absRoot)) {
      res.status(400).json({ error: 'System root directories cannot be used as a workspace.' });
      return;
    }
    if (!fs.existsSync(absRoot)) {
      if (!initIfEmpty) {
        res.status(404).json({ error: 'The workspace folder does not exist. Enable initialization to create it.' });
        return;
      }
    }
    try {
      const workspaceRoot = resolveLocalWorkspaceRoot(absRoot);
      if (!isAllowedLocalRoot(workspaceRoot)) {
        res.status(400).json({ error: 'System root directories cannot be used as a workspace.' });
        return;
      }
      if (initIfEmpty) {
        await initWorkspaceIfEmpty(workspaceRoot, cleanUser);
      } else if (!fs.statSync(workspaceRoot).isDirectory()) {
        res.status(400).json({ error: 'Workspace path must be a directory.' });
        return;
      }
      session.state.connection.worktreePath = fs.realpathSync.native(workspaceRoot);
      updatePresenceFileLocal(session.state.connection.worktreePath, cleanUser, 'code', 'Workspace root');
      await refreshLocalState(session);
    } catch {
      res.status(500).json({ error: 'Could not open the local workspace. Check the folder and your permissions.' });
      return;
    }

    session.pollTimer = setInterval(() => {
      if (!session.sseClients.size) return;
      try {
        let changed = false;
        for (const { job, startedAtMs } of localJobsFor(session)) {
          if (job.state === 'RUNNING') {
            job.runtimeSeconds = Math.round((Date.now() - startedAtMs) / 1000);
            job.runtime = formatDuration(job.runtimeSeconds);
            changed = true;
          }
        }
        const nextTeam = loadLocalPresence(session.state.connection.worktreePath);
        if (changed || JSON.stringify(nextTeam) !== JSON.stringify(session.state.team)) {
          session.state.team = nextTeam;
          broadcastState(session);
        }
      } catch {}
    }, 2000);

    sessions.set(token, session);
    res.json({ ok: true, token, state: session.state });
    return;
  }

  // SSH Mode
  if (!sshWorkspace) {
    res.status(400).json({ error: 'Valid SSH workspace path is required.' });
    return;
  }
  if (typeof host !== 'string' || !SAFE_HOST_RE.test(host.trim())) {
    res.status(400).json({ error: 'Valid SSH host is required.' });
    return;
  }
  const cleanHost = host.trim();
  const cleanPort = Number(port) || 22;
  if (!Number.isInteger(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
    res.status(400).json({ error: 'Invalid SSH port.' });
    return;
  }
  const cleanJump = typeof jumpHost === 'string' && jumpHost.trim() ? jumpHost.trim() : undefined;
  if (cleanJump && !SAFE_JUMP_RE.test(cleanJump)) {
    res.status(400).json({ error: 'Invalid jump host format.' });
    return;
  }

  const remoteArgs = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'PermitLocalCommand=no',
    '-x',
    '-T',
    '-o', 'ConnectTimeout=6',
    '-o', 'ServerAliveInterval=30',
    '-p', String(cleanPort),
  ];
  if (cleanJump) remoteArgs.push('-J', cleanJump);
  remoteArgs.push(`${cleanUser}@${cleanHost}`, sshWorkspace.command);

  session.sshArgs = remoteArgs;
  session.state.connection.host = cleanHost;
  session.state.connection.sshPort = cleanPort;
  session.state.connection.jumpHost = cleanJump;
  try {
    await connectSsh(session);
    session.pollTimer = setInterval(() => void pollSsh(session), 2000);
    sessions.set(token, session);
    res.json({ ok: true, token, state: session.state });
  } catch {
    void closeSshProcesses(session)?.catch(() => {});
    res.status(502).json({ error: session.state.connection.sshError || sshAgentUnavailable });
  }
});

post('/api/auth/logout', async (req, res) => {
  const session = getSessionFromReq(req);
  if (session) {
    try {
      await session.mlflowTunnel?.close();
    } catch {
      res.status(503).json({ error: 'Could not confirm the MLflow port closed. Retry or stop the SSH master.' });
      return;
    }
    destroySession(session.token);
  }
  res.json({ ok: true });
});

// ---------- Authenticated Cluster Routes ----------

app.get('/api/cluster/events', requireAuth, (req, res) => {
  const session = getCtx(req);
  if (session.sseClients.size >= MAX_SSE_CLIENTS_PER_SESSION) {
    res.status(429).json({ error: 'Too many open event streams for this session.' });
    return;
  }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  session.sseClients.add(res);
  if (req.get('X-GridHelm-Visibility') !== 'hidden') session.visibleSseClients.add(res);
  broadcastState(session);

  res.once('close', () => {
    session.sseClients.delete(res);
    session.visibleSseClients.delete(res);
  });
});

app.get('/api/cluster/state', requireAuth, (req, res) => {
  res.json(getCtx(req).state);
});

post('/api/cluster/folder', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { path: dirPath } = req.body ?? {};
  const nextDir = typeof dirPath === 'string' && dirPath.trim() ? dirPath.trim() : '.';
  try {
    if (session.mode === 'ssh') {
      validateWorkspacePath(nextDir);
      const previousDirectory = session.currentDir;
      session.currentDir = nextDir;
      try {
        if (!session.sshProcess) throw new Error('SSH agent is not connected');
        await refreshSshState(session);
      } catch (error) {
        if (session.currentDir === nextDir) session.currentDir = previousDirectory;
        throw error;
      }
    } else {
      const rootDir = session.state.connection.worktreePath;
      const target = resolveWorkspacePath(rootDir, nextDir);
      if (!fs.lstatSync(target).isDirectory()) throw new Error('Workspace path is not a directory');
      session.state.entries = listLocalFolder(rootDir, nextDir);
      session.currentDir = nextDir;
    }
    broadcastState(session);
    res.json({ ok: true, currentDir: session.currentDir, state: session.state });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid directory' });
  }
});

post('/api/cluster/files/open', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { path: filePath } = req.body ?? {};
  if (typeof filePath !== 'string' || !filePath.trim()) {
    res.status(400).json({ error: 'File path is required' });
    return;
  }
  try {
    if (session.mode === 'ssh') {
      validateWorkspacePath(filePath);
      const selection = (session.fileSelectionVersion ?? 0) + 1;
      session.fileSelectionVersion = selection;
      session.selectedFilePath = filePath;
      try {
        await refreshSshSelectedFile(session);
      } catch (error) {
        if (session.fileSelectionVersion === selection) session.selectedFilePath = session.state.activeFile?.path ?? null;
        throw error;
      }
    } else {
      const rootDir = session.state.connection.worktreePath;
      const selection = (session.fileSelectionVersion ?? 0) + 1;
      session.fileSelectionVersion = selection;
      const file = await readLocalWorkspaceFile(rootDir, filePath, session.state.connection.user);
      if (session.fileSelectionVersion === selection) {
        session.selectedFilePath = filePath;
        session.state.activeFile = file;
        updatePresenceFileLocal(rootDir, session.state.connection.user, 'code', filePath);
        session.state.team = loadLocalPresence(rootDir);
      }
    }
    broadcastState(session);
    res.json({ ok: true, state: session.state });
  } catch (err: unknown) {
    res.status(404).json({ error: err instanceof Error ? err.message : 'Unable to open file' });
  }
});

post('/api/cluster/files/create', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { path: filePath, content } = req.body ?? {};
  if (typeof filePath !== 'string' || !filePath.trim()) {
    res.status(400).json({ error: 'File path is required' });
    return;
  }
  const cleanPath = filePath.trim().replace(/^\/+/, '');
  const initialContent = typeof content === 'string' ? content : '';
  if (Buffer.byteLength(initialContent, 'utf8') > MAX_EDITOR_BYTES) {
    res.status(413).json({ error: 'Files up to 2 MB can be created in the editor.' });
    return;
  }

  try {
    validateWorkspacePath(cleanPath);
    if (session.mode === 'ssh') {
      await callAgent(session, 'write_file', { path: cleanPath, content: initialContent, createOnly: true });
      session.selectedFilePath = cleanPath;
      await refreshSshState(session);
    } else {
      const rootDir = session.state.connection.worktreePath;
      const target = resolveWorkspacePath(rootDir, cleanPath);
      if (fs.existsSync(target)) {
        res.status(409).json({ error: 'File already exists' });
        return;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, initialContent, { encoding: 'utf8', flag: 'wx' });
      session.selectedFilePath = cleanPath;
      appendActivityLocal(session, session.state.connection.user, 'created file', cleanPath, 'code', cleanPath);
      await refreshLocalState(session);
    }
    broadcastState(session);
    res.json({ ok: true, path: cleanPath, state: session.state });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to create file' });
  }
});

post('/api/cluster/files/save', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { path: filePath, content, expectedMtimeMs, force, sync, expectedBranch } = req.body ?? {};
  if (typeof filePath !== 'string' || typeof content !== 'string' ||
      typeof expectedBranch !== 'string' || !expectedBranch ||
      (expectedMtimeMs !== undefined && !Number.isFinite(expectedMtimeMs)) ||
      (sync === true && (force === true || !Number.isFinite(expectedMtimeMs)))) {
    res.status(400).json({ error: 'A valid file path, content, and original branch are required.' });
    return;
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_EDITOR_BYTES) {
    res.status(413).json({ error: 'Files up to 2 MB can be saved in the editor.' });
    return;
  }
  const expectedRevision = force === true ? undefined : expectedMtimeMs;

  let release: (() => void) | undefined;
  try {
    validateWorkspacePath(filePath);
    if (session.mode === 'ssh') {
      const result = await callAgent(session, 'write_branch_file', {
        path: filePath,
        content,
        expectedMtimeMs: expectedRevision,
        expectedBranch,
        sync: sync === true,
      });
      if (result.branchChanged) {
        await refreshSshState(session).catch(() => { session.nextWorkspaceRefresh = 0; });
        broadcastState(session);
        res.status(409).json({ ...result, state: session.state });
        return;
      }
      if (result.conflict) {
        res.status(409).json(result);
        return;
      }
      if (!result.ok) {
        throw new Error(result.error === 'Unknown method: write_branch_file'
          ? 'Update cluster_agent.py on the server and reconnect before saving files.'
          : String(result.error || 'Could not save the file.'));
      }
      await refreshSshState(session).catch(() => {});
      broadcastState(session);
      res.json({ ok: true, path: filePath, savedMtimeMs: result.mtimeMs, state: session.state });
      return;
    }

    const rootDir = session.state.connection.worktreePath;
    release = lockWorkspaceGitWrite(rootDir);
    if (!release) {
      res.status(409).json({ error: 'A workspace write is in progress. Try again.' });
      return;
    }
    const branch = await currentLocalBranch(rootDir);
    if (branch !== expectedBranch) {
      await refreshLocalState(session).catch(() => {});
      broadcastState(session);
      res.status(409).json({
        branchChanged: true,
        syncPaused: sync === true,
        error: 'The branch no longer matches this edit. Switch back to the original branch before saving.',
        state: session.state,
      });
      return;
    }
    const target = resolveWorkspacePath(rootDir, filePath);
    if (typeof expectedRevision === 'number') {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        res.status(409).json({ conflict: true, error: 'File was removed or replaced since you opened it.', serverContent: '' });
        return;
      }
      const currentMtime = Math.round(stat.mtimeMs);
      if (currentMtime !== expectedRevision) {
        const serverContent = readEditorText(target);
        res.status(409).json({
          conflict: true,
          error: serverContent === undefined ? 'The changed file exceeds 2 MB. Open it outside GridHelm.' : 'File changed on disk since you opened it.',
          serverMtimeMs: currentMtime,
          serverContent,
        });
        return;
      }
    }

    writeFileAtomicSafe(target, content);
    const savedMtimeMs = Math.round(fs.lstatSync(target).mtimeMs);
    const selection = session.fileSelectionVersion;
    await Promise.all([
      getLocalChangedPaths(rootDir).then((changes) => Object.assign(session.state, changes)),
      (async () => {
        if (session.selectedFilePath !== filePath) return;
        const file = await readLocalWorkspaceFile(rootDir, filePath, session.state.connection.user);
        if (session.selectedFilePath === filePath && session.fileSelectionVersion === selection) session.state.activeFile = file;
      })().catch(() => {}),
    ]);
    try {
      session.state.entries = listLocalFolder(rootDir, session.currentDir);
    } catch {}
    broadcastState(session);
    res.json({ ok: true, path: filePath, savedMtimeMs, state: session.state });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Save failed' });
  } finally {
    release?.();
  }
});

post('/api/cluster/files/note', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { path: filePath, text } = req.body ?? {};
  if (typeof filePath !== 'string' || typeof text !== 'string' || !text.trim() || text.trim().length > 4000) {
    res.status(400).json({ error: 'File path and a note of 1 to 4,000 characters are required' });
    return;
  }
  let normalizedPath: string;
  try {
    normalizedPath = validateWorkspacePath(filePath).join('/');
    if (!normalizedPath) throw new Error('Invalid workspace path');
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid file path' });
    return;
  }

  const note: FileNote = {
    id: `fn-${Date.now()}`,
    author: session.state.connection.user,
    text: text.trim(),
    timestamp: nowTimeLabel(),
  };

  if (session.mode === 'local') {
    const rootDir = session.state.connection.worktreePath;
    const notesFile = hubFile(rootDir, 'notes.json');
    const allNotes = readJsonSafe<Record<string, FileNote[]>>(notesFile, {});
    const existing = Object.hasOwn(allNotes, normalizedPath) && Array.isArray(allNotes[normalizedPath]) ? allNotes[normalizedPath] : [];
    const nextNotes = Object.assign(Object.create(null) as Record<string, FileNote[]>, allNotes);
    nextNotes[normalizedPath] = [note, ...existing];
    writeJsonSafe(notesFile, nextNotes);
    await refreshLocalState(session);
  } else if (session.state.activeFile && session.state.activeFile.path === normalizedPath) {
    session.state.activeFile.notes = [note, ...(session.state.activeFile.notes || [])];
  }

  broadcastState(session);
  res.json({ ok: true, state: session.state });
});

post('/api/cluster/files/resolve', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { path: filePath, resolution } = req.body ?? {};
  if (typeof filePath !== 'string' || !['current', 'incoming', 'both'].includes(resolution)) {
    res.status(400).json({ error: 'Invalid conflict resolution payload' });
    return;
  }

  try {
    validateWorkspacePath(filePath);
    if (isProtectedGitPath(filePath)) throw new Error('Private workspace files cannot be staged through GridHelm.');
    if (session.mode === 'ssh') {
      const result = await callAgent(session, 'resolve_conflict', { path: filePath, resolution });
      if (!result.ok) {
        throw new Error(result.error === 'Unknown method: resolve_conflict'
          ? 'Update cluster_agent.py on the server and reconnect before resolving conflicts.'
          : String(result.error || 'Could not stage the resolved file.'));
      }
      await refreshSshState(session).catch(() => { session.nextWorkspaceRefresh = 0; });
    } else {
      const rootDir = session.state.connection.worktreePath;
      const target = resolveWorkspacePath(rootDir, filePath);
      const index = await runExec('git', ['--literal-pathspecs', 'ls-files', '--unmerged', '-z', '--', filePath], rootDir, false);
      if (!index.ok) throw new Error(index.stderr || 'Could not read the Git index.');
      const stages = new Set(index.stdout.split('\0').flatMap((entry) => {
        const header = /^\d+ [a-f0-9]+ ([123])\t/.exec(entry);
        return header && entry.slice(header[0].length) === filePath ? [header[1]] : [];
      }));
      if (!stages.has('2') || !stages.has('3')) throw new Error('This file no longer has both sides of a conflict.');
      if (resolution === 'both') {
        const gitBytes = async (...args: string[]) => (await execFileAsync('git', args, {
          cwd: rootDir, encoding: 'buffer', timeout: 12000, maxBuffer: 4 * 1024 * 1024,
        })).stdout;
        const contents = await Promise.all([
          gitBytes('show', ':2:' + filePath),
          stages.has('1') ? gitBytes('show', ':1:' + filePath) : Buffer.alloc(0),
          gitBytes('show', ':3:' + filePath),
        ]);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-merge-'));
        try {
          const inputs = ['ours', 'base', 'theirs'].map((name) => path.join(dir, name));
          contents.forEach((content, i) => fs.writeFileSync(inputs[i], content));
          writeFileAtomicSafe(target, await gitBytes('merge-file', '--union', '-p', ...inputs));
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      } else {
        const checkedOut = await runExec('git', ['--literal-pathspecs', 'checkout', resolution === 'incoming' ? '--theirs' : '--ours', '--', filePath], rootDir);
        if (!checkedOut.ok) throw new Error(checkedOut.stderr || 'Could not check out the chosen side.');
      }
      const staged = await runExec('git', ['--literal-pathspecs', 'add', '--', filePath], rootDir);
      if (!staged.ok) throw new Error(staged.stderr || 'Could not stage the resolved file.');
      appendActivityLocal(session, session.state.connection.user, 'resolved merge conflict in', filePath, 'code', filePath);
      await refreshLocalState(session);
    }
    broadcastState(session);
    res.json({ ok: true, state: session.state });
  } catch (err: unknown) {
    if (session.mode === 'ssh') session.nextWorkspaceRefresh = 0;
    res.status(500).json({ error: err instanceof Error ? err.message : 'Conflict resolution failed' });
  }
});

post('/api/cluster/mode', requireAuth, (req, res) => {
  const session = getCtx(req);
  const { editMode } = req.body ?? {};
  if (editMode !== 'browser' && editMode !== 'local-sync') {
    res.status(400).json({ error: 'Invalid editMode' });
    return;
  }
  session.state.editMode = editMode as EditMode;
  broadcastState(session);
  res.json({ ok: true, state: session.state });
});

post('/api/cluster/git/commit', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { message, paths, expectedBranch } = req.body ?? {};
  if (typeof message !== 'string' || !message.trim()) {
    res.status(400).json({ error: 'Commit message is required' });
    return;
  }
  if (!Array.isArray(paths) || !paths.length || paths.length > 500 || paths.some((filename) =>
    typeof filename !== 'string' || !filename || isProtectedGitPath(filename))) {
    res.status(400).json({ error: 'Select between 1 and 500 changed files. Private workspace files cannot be committed through GridHelm.' });
    return;
  }
  if (typeof expectedBranch !== 'string' || !expectedBranch) {
    res.status(400).json({ error: 'Refresh GridHelm and review the branch before committing.' });
    return;
  }

  try {
    if (session.mode === 'ssh') {
      const result = await callAgent(session, 'git_commit_branch', { message: message.trim(), paths, expectedBranch });
      if (result.error === 'Unknown method: git_commit_branch') {
        res.status(400).json({ error: 'Update cluster_agent.py on the server and reconnect before committing.' });
        return;
      }
      if (result.branchChanged === true) throw new CommitBranchChanged();
      if (result.interrupted === true) throw new CommitInterrupted();
      if (result.ok !== true) {
        const error = result.reason === 'other_staged_files' ? 'Other files are already staged. Review them before committing.'
          : result.reason === 'selection_changed' ? 'The selected changes could not be found. Refresh and review the file list.'
            : commitFailed;
        res.status(400).json({ error });
        return;
      }
      res.json(await finishGitSuccess(session, 'Commit'));
      return;
    }

    const rootDir = session.state.connection.worktreePath;
    const release = lockWorkspaceGitWrite(rootDir);
    if (!release) {
      res.status(409).json({ error: 'A workspace write is in progress. Try again.' });
      return;
    }
    try {
      await commitReviewedPaths(rootDir, message.trim(), paths, expectedBranch);
    } finally {
      release();
    }
    res.json(await finishGitSuccess(session, 'Commit', { action: 'committed on', branch: expectedBranch }));
  } catch (err: unknown) {
    if (err instanceof CommitBranchChanged) {
      await refreshGitWorkspace(session);
      res.status(409).json({ error: commitBranchChanged, state: session.state });
      return;
    }
    if (err instanceof CommitInterrupted) {
      await refreshGitWorkspace(session);
      res.status(504).json({ error: commitUnconfirmed, state: session.state });
      return;
    }
    if (session.mode === 'ssh') {
      res.status(500).json({ error: commitUnconfirmed });
      return;
    }
    res.status(400).json({ error: err instanceof CommitError ? err.message : commitFailed });
  }
});

post('/api/cluster/git/branch', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { branch, create } = req.body ?? {};
  if (typeof branch !== 'string' || !branch.trim() || !SAFE_BRANCH_RE.test(branch.trim())) {
    res.status(400).json({ error: 'Valid branch name is required' });
    return;
  }

  const cleanBranch = branch.trim();
  try {
    if (session.mode === 'ssh') {
      const r = await callAgent(session, 'git_checkout', { branch: cleanBranch, create: Boolean(create) });
      if (!r.ok) {
        res.status(400).json({ error: String(r.output || 'Branch switch failed') });
        return;
      }
      await refreshSshState(session);
    } else {
      const rootDir = session.state.connection.worktreePath;
      const args = create ? ['switch', '-c', cleanBranch] : ['switch', cleanBranch];
      const r = await runLocalBranchChange(rootDir, args);
      if (!r.ok) {
        res.status(400).json({ error: r.stderr || r.stdout || 'Branch switch failed' });
        return;
      }
      appendActivityLocal(session, session.state.connection.user, create ? 'created branch' : 'switched to branch', cleanBranch, 'code');
      await refreshLocalState(session);
    }
    broadcastState(session);
    res.json({ ok: true, state: session.state });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Branch error' });
  }
});

post('/api/cluster/git/pull', requireAuth, async (req, res) => {
  const session = getCtx(req);
  try {
    const result = session.mode === 'ssh'
      ? await callAgent(session, 'git_pull')
      : await runLocalBranchChange(session.state.connection.worktreePath, ['pull', '--rebase']);
    if ('busy' in result && result.busy === true) {
      res.status(409).json({ error: 'A workspace write is in progress. Try again.' });
      return;
    }
    if (result.ok !== true) {
      // A rebase can update the worktree and index before it stops on a conflict.
      const refreshed = await refreshGitWorkspace(session);
      const hasConflicts = refreshed && session.state.conflictPaths.length > 0;
      const interrupted = 'interrupted' in result && result.interrupted === true;
      const error = interrupted ? pullUnconfirmed : hasConflicts
        ? 'Pull paused because of Git conflicts. Review the conflicted files before continuing.' : pullFailed;
      res.status(interrupted ? 504 : 400).json({ error, state: session.state });
      return;
    }
    const activity = session.mode === 'local' ? { action: 'pulled', branch: session.state.currentBranch } : undefined;
    res.json(await finishGitSuccess(session, 'Pull', activity));
  } catch {
    await refreshGitWorkspace(session);
    res.status(500).json({ error: pullUnconfirmed, state: session.state });
  }
});

post('/api/cluster/git/push-target', requireAuth, async (req, res) => {
  const session = getCtx(req);
  try {
    if (session.mode === 'ssh') {
      const result = await callAgent(session, 'git_push_target');
      if (result.error === 'Unknown method: git_push_target') {
        throw new PushTargetError('Update cluster_agent.py on the server and reconnect before pushing.');
      }
      if (!result.target) throw new Error('Push target unavailable');
      res.json({ ok: true, target: result.target });
      return;
    }
    res.json({ ok: true, target: await localPushTarget(session.state.connection.worktreePath) });
  } catch (error) {
    res.status(400).json({ error: error instanceof PushTargetError ? error.message : 'Could not find a push destination. Check the connection and the branch’s upstream in Git.' });
  }
});

post('/api/cluster/git/push', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const target = req.body?.target;
  if (!target || typeof target.source !== 'string' || typeof target.remote !== 'string' ||
      typeof target.destination !== 'string' || typeof target.endpointId !== 'string') {
    res.status(400).json({ error: 'Confirm a push destination first.' });
    return;
  }
  try {
    if (session.mode === 'ssh') {
      const result = await callAgent(session, 'git_push_branch', { target });
      if (result.error === 'Unknown method: git_push_branch') {
        res.status(400).json({ error: 'Update cluster_agent.py on the server and reconnect before pushing.' });
        return;
      }
      if (result.destinationChanged) {
        res.status(409).json({ error: pushDestinationChanged });
        return;
      }
      if (result.ok === true) {
        res.json(await finishGitSuccess(session, 'Push'));
      } else {
        await refreshGitWorkspace(session);
        res.json({ ok: false, error: result.interrupted ? pushUnconfirmed : pushFailed, state: session.state });
      }
      return;
    }

    const rootDir = session.state.connection.worktreePath;
    const confirmed = await localPushTarget(rootDir);
    if (target.source !== confirmed.source || target.remote !== confirmed.remote ||
        target.destination !== confirmed.destination || target.endpointId !== confirmed.endpointId) {
      res.status(409).json({ error: pushDestinationChanged });
      return;
    }
    const r = await runExec('git', [
      'push', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no', '--',
      confirmed.remote, confirmed.source + ':' + confirmed.destination,
    ], rootDir);
    if (!r.ok) {
      res.status(r.interrupted ? 504 : 400).json({ error: r.interrupted ? pushUnconfirmed : pushFailed });
      return;
    }
    const activity = { action: 'pushed', branch: confirmed.source.slice('refs/heads/'.length) };
    res.json(await finishGitSuccess(session, 'Push', activity));
  } catch (err: unknown) {
    const message = err instanceof PushTargetError ? err.message : session.mode === 'ssh' ? pushUnconfirmed : pushFailed;
    res.status(err instanceof PushTargetError ? 400 : 500).json({ error: message });
  }
});

post('/api/cluster/presets/save', requireAuth, (req, res) => {
  const session = getCtx(req);
  const { name, script, partition, gpus, gpuType, memoryGb, timeLimit } = req.body ?? {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
    res.status(400).json({ error: 'Preset name (1 to 100 characters) is required' });
    return;
  }
  if (session.state.presets.length >= 50) {
    res.status(400).json({ error: 'Maximum of 50 presets reached.' });
    return;
  }
  const cleanScript = typeof script === 'string' && script.trim() ? script.trim() : 'train.py';
  try {
    validateWorkspacePath(cleanScript);
  } catch {
    res.status(400).json({ error: 'Invalid preset script path.' });
    return;
  }
  const preset: JobPreset = {
    id: `preset-${Date.now()}`,
    name: name.trim(),
    script: cleanScript,
    partition: typeof partition === 'string' && /^[\w.-]{1,64}$/.test(partition) ? partition : 'gpu-a100',
    gpus: Math.max(1, Math.min(8, Number(gpus) || 1)),
    gpuType: typeof gpuType === 'string' ? gpuType.slice(0, 64) : 'A100-80GB',
    memoryGb: Math.max(16, Math.min(512, Number(memoryGb) || 64)),
    timeLimit: typeof timeLimit === 'string' ? timeLimit.slice(0, 32) : '04:00:00',
  };
  session.state.presets.push(preset);
  if (session.mode === 'local') {
    writeJsonSafe(hubFile(session.state.connection.worktreePath, 'presets.json'), session.state.presets);
  }
  broadcastState(session);
  res.json({ ok: true, state: session.state });
});

post('/api/cluster/jobs/submit', requireAuth, async (req, res) => {
  const session = getCtx(req);
  if (session.state.connection.windowsWorkspace) {
    res.status(409).json({ error: 'Job submission requires Slurm and is unavailable over Windows SSH.' });
    return;
  }
  let request;
  try {
    request = parseJobRequest(req.body ?? {});
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid job request' });
    return;
  }
  const { name, script: cleanScript, partition: cleanPartition, gpus: gpuCount, memoryGb: mem, timeLimit, customSlurm } = request;
  const gpuType = cleanPartition === 'gpu-h100' ? 'H100-80GB' : cleanPartition === 'gpu-a100' ? 'A100-80GB' : 'GPU';
  const snapId = 'snap-' + crypto.randomBytes(8).toString('hex');

  if (session.mode === 'ssh') {
    try {
      const generatedScript = customSlurm.trim() ? customSlurm : makeSlurmScript(request, snapId);
      const snap = await callAgent(session, 'create_snapshot', { snapId, entrypoint: cleanScript });
      const snapshot: CodeSnapshot = {
        id: snapId,
        commitHash: String(snap.commitHash || 'HEAD'),
        branch: String(snap.branch || session.state.currentBranch),
        hasUncommittedPatch: Boolean(snap.hasUncommittedPatch),
        patchSummary: snap.hasUncommittedPatch ? 'HEAD + uncommitted changes frozen' : 'Clean commit HEAD',
        diffPreview: redactJobText(String(snap.diffPreview || '')),
        createdAt: new Date().toISOString(),
        author: session.state.connection.user,
      };
      const record = {
        name, user: session.state.connection.user, script: cleanScript, partition: cleanPartition,
        gpus: gpuCount, gpuType, memoryGb: mem, timeLimit, snapshot, submittedAt: snapshot.createdAt,
      };
      const sbatchRes = await callAgent(session, 'sbatch', { script: generatedScript, snapId, record });
      if (sbatchRes.error || !sbatchRes.jobId) {
        res.status(502).json({ error: redactJobText(String(sbatchRes.error || 'Slurm did not return a job ID')) });
        return;
      }
      session.state.snapshots.unshift(snapshot);
      session.focusedJobId = String(sbatchRes.jobId);
      await refreshSshQueue(session).catch(() => {});
      session.nextQueueRefresh = Date.now() + 15000;
      broadcastState(session);
      res.json({ ok: true, job: { id: String(sbatchRes.jobId), snapshotId: snapId }, warning: sbatchRes.warning, state: session.state });
    } catch (err: unknown) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'sbatch failed' });
    }
    return;
  }

  // Local mode: create real snapshot copy in .hub/snapshots/<snapId>
  const rootDir = session.state.connection.worktreePath;
  const snapshotsDir = hubFile(rootDir, 'snapshots');
  const snapDir = hubFile(rootDir, 'snapshots/' + snapId);
  try {
    if (!fs.lstatSync(resolveWorkspacePath(rootDir, cleanScript)).isFile()) throw new Error('Script is not a regular file');
  } catch {
    res.status(400).json({ error: 'Selected script does not exist in the workspace.' });
    return;
  }
  let snapshotCreated = false;
  try {
    const paths = await localGitSnapshotCandidates(rootDir);
    const manifest = prepareLocalSnapshot(rootDir, paths);
    if (!manifest.files.some((file) => file.relative === cleanScript)) {
      throw new Error('The selected script is excluded from the snapshot.');
    }
    enforceLocalSnapshotBudget(snapshotsDir, manifest);
    fs.mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(snapDir, { mode: 0o700 });
    snapshotCreated = true;
    copyLocalSnapshot(rootDir, snapDir, manifest);
  } catch (error) {
    if (snapshotCreated) {
      try { removeLocalCopy(snapshotsDir, snapId); } catch {}
    }
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not prepare the local snapshot.' });
    return;
  }

  const [headRes, diffRes] = await Promise.all([
    runExec('git', ['rev-parse', '--short', 'HEAD'], rootDir),
    runExec('git', ['diff', '--quiet', 'HEAD'], rootDir),
  ]);
  const commitHash = headRes.ok && headRes.stdout ? headRes.stdout : 'working';
  const hasPatch = headRes.ok && !diffRes.ok;

  const snapshot: CodeSnapshot = {
    id: snapId,
    commitHash,
    branch: session.state.currentBranch,
    hasUncommittedPatch: hasPatch,
    patchSummary: hasPatch ? 'Commit HEAD + uncommitted diff frozen' : 'Clean commit HEAD',
    diffPreview: '',
    createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    author: session.state.connection.user,
  };
  const snapshotFile = hubFile(rootDir, 'snapshots.json');
  session.state.snapshots = [snapshot, ...readJsonSafe<CodeSnapshot[]>(snapshotFile, [])];
  writeJsonSafe(snapshotFile, session.state.snapshots);

  const jobId = 'local-' + crypto.randomUUID();
  const runId = 'run-' + Date.now() + '-' + crypto.randomUUID();
  const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  const newJob: SlurmJob = {
    id: jobId,
    name: name.trim(),
    user: session.state.connection.user,
    script: cleanScript,
    partition: 'local',
    gpus: 0,
    gpuType: '',
    memoryGb: 0,
    timeLimit: '',
    state: 'RUNNING',
    node: 'localhost',
    runtime: '00:00:00',
    runtimeSeconds: 0,
    estimatedStart: `Started ${nowStr}`,
    submittedAt: nowStr,
    snapshotId: snapId,
    mlflowRunId: runId,
    runnerType: 'local-process',
    progress: null,
    logs: [
      `[${nowStr}] Frozen snapshot ${snapId} at ${snapDir}`,
      `[${nowStr}] Python entrypoint: ${cleanScript}`,
    ],
    slurmScript: '',
  };

  const newRun: ExperimentRun = {
    id: runId,
    name: name.trim(),
    jobId,
    snapshotId: snapId,
    user: session.state.connection.user,
    status: 'RUNNING',
    startedAt: nowStr,
    duration: '00:00:00',
    isBest: false,
    params: {
      script: cleanScript,
      snapshot: snapId,
    },
    metrics: {
      valLoss: 0,
      trainLoss: 0,
      perplexity: 0,
      tokensPerSec: 0,
    },
    series: [],
    artifacts: [
      {
        name: 'snapshot_manifest.txt',
        type: 'log',
        size: '1 KB',
        preview: `Snapshot: ${snapId}\nCommit: ${commitHash}\nBranch: ${session.state.currentBranch}\nScript: ${cleanScript}`,
      },
    ],
    notes: [],
  };

  persistLocalRun(rootDir, newRun);
  session.state.jobs.unshift(newJob);
  session.state.runs.unshift(newRun);
  try {
    appendActivityLocal(session, session.state.connection.user, 'launched job', `#${jobId} (${name.trim()}) · ${snapId}`, 'jobs', jobId);
  } catch {
    newJob.logs.push('[Error] Could not save workspace activity.');
  }
  launchLocalSubprocessJob(session, newJob, snapDir, newRun.id);
  broadcastState(session);
  res.json({ ok: true, job: newJob, state: session.state });
});

post('/api/cluster/jobs/:id/cancel', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const jobId = String(req.params.id);

  if (session.mode === 'ssh') {
    try {
      const job = session.state.jobs.find((entry) => entry.id === jobId && entry.user === session.state.connection.user);
      if (!/^\d+(?:_\d+)?$/.test(jobId) || !job) {
        res.status(404).json({ error: 'Job not found in your queue' });
        return;
      }
      if (session.state.connection.slurmQueue?.status !== 'fresh') {
        res.status(503).json({ error: 'The Slurm queue is stale. Wait for a successful refresh before cancelling.' });
        return;
      }
      if (!matchesSlurmAction(job.recordKey, req.body?.recordKey)) {
        res.status(409).json({ error: 'This job changed. Refresh the queue before cancelling.' });
        return;
      }
      const result = await callAgent(session, 'scancel', { jobId, recordKey: job.recordKey });
      if (!result.ok) {
        res.status(502).json({ error: String(result.error || 'Slurm did not cancel the job') });
        return;
      }
      session.nextQueueRefresh = 0;
      broadcastState(session);
      res.json({ ok: true, state: session.state });
    } catch (err: unknown) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'scancel failed' });
    }
    return;
  }

  const local = localJobsFor(session).find(({ job }) => job.id === jobId);
  const job = local?.job ?? session.state.jobs.find((entry) => entry.id === jobId);
  if (!job) {
    res.status(404).json({ error: 'Job not found' });
    return;
  }
  if (job.state !== 'RUNNING' && job.state !== 'PENDING') {
    res.status(409).json({ error: 'The job is no longer active.' });
    return;
  }
  if (!local) {
    res.status(409).json({ error: 'The local process is no longer available.' });
    return;
  }
  if (!requestLocalJobCancellation(local)) {
    res.status(409).json({ error: local.cancellationRequested ? 'Cancellation is already in progress.' : 'The local process is no longer running.' });
    return;
  }
  job.logs.push(`[${new Date().toLocaleTimeString()}] Cancellation requested by ${session.state.connection.user}`);
  publishLocalJob(session.state.connection.worktreePath, job);
  res.json({ ok: true, state: session.state });
});

post('/api/cluster/jobs/:id/resubmit', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const src = session.state.jobs.find((j) => j.id === req.params.id);
  if (!src) {
    res.status(404).json({ error: 'Job not found' });
    return;
  }
  if (session.mode === 'ssh') {
    try {
      if (src.snapshotId === 'live-cluster' || src.user !== session.state.connection.user) {
        res.status(400).json({ error: 'Only jobs submitted by you through GridHelm can be resubmitted.' });
        return;
      }
      if (!src.retryable || !matchesSlurmAction(src.recordKey, req.body?.recordKey)) {
        res.status(409).json({ error: 'This job changed or has no isolated retry. Refresh the queue or submit a new job.' });
        return;
      }
      const sbatchRes = await callAgent(session, 'resubmit_job', { jobId: src.id, recordKey: src.recordKey });
      if (sbatchRes.error || !sbatchRes.jobId) {
        res.status(502).json({ error: redactJobText(String(sbatchRes.error || 'Slurm did not return a job ID')) });
        return;
      }
      session.focusedJobId = String(sbatchRes.jobId);
      await refreshSshQueue(session).catch(() => {});
      session.nextQueueRefresh = Date.now() + 15000;
      broadcastState(session);
      res.json({ ok: true, job: { id: String(sbatchRes.jobId || src.id) }, state: session.state });
    } catch (err: unknown) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Resubmit failed' });
    }
    return;
  }

  const rootDir = session.state.connection.worktreePath;
  const snapDir = hubFile(rootDir, 'snapshots/' + src.snapshotId);
  if (!fs.existsSync(snapDir)) {
    res.status(404).json({ error: 'The original job snapshot is unavailable.' });
    return;
  }
  const newId = 'local-' + crypto.randomUUID();
  const runId = 'run-' + Date.now() + '-' + crypto.randomUUID();
  const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  const cloned: SlurmJob = {
    ...src,
    id: newId,
    state: 'RUNNING',
    runtime: '00:00:00',
    runtimeSeconds: 0,
    estimatedStart: `Started ${nowStr}`,
    submittedAt: nowStr,
    mlflowRunId: runId,
    failureReason: undefined,
    progress: null,
    logs: [`[${nowStr}] Resubmitted from #${src.id} using frozen snapshot ${src.snapshotId}`],
  };

  const newRun: ExperimentRun = {
    id: runId,
    name: `${src.name} (retry)`,
    jobId: newId,
    snapshotId: src.snapshotId,
    user: session.state.connection.user,
    status: 'RUNNING',
    startedAt: nowStr,
    duration: '00:00:00',
    isBest: false,
    params: { script: src.script, snapshot: src.snapshotId },
    metrics: { valLoss: 0, trainLoss: 0, perplexity: 0, tokensPerSec: 0 },
    series: [],
    artifacts: [],
    notes: [],
  };

  persistLocalRun(rootDir, newRun);
  session.state.jobs.unshift(cloned);
  session.state.runs.unshift(newRun);
  try {
    appendActivityLocal(session, session.state.connection.user, 'resubmitted job', `#${newId} (snapshot ${src.snapshotId})`, 'jobs', newId);
  } catch {
    cloned.logs.push('[Error] Could not save workspace activity.');
  }
  launchLocalSubprocessJob(session, cloned, snapDir, newRun.id);
  broadcastState(session);
  res.json({ ok: true, job: cloned, state: session.state });
});

post('/api/cluster/metrics/log', requireAuth, (req, res) => {
  const session = getCtx(req);
  const { runId, step, trainLoss, valLoss, lr, throughput } = req.body ?? {};
  const run = session.state.runs.find((r) => r.id === runId);
  if (!run || typeof step !== 'number' || !Number.isFinite(step) || step < 0) {
    res.status(400).json({ error: 'Valid runId (with an existing run) and numeric step are required' });
    return;
  }
  const tLoss = typeof trainLoss === 'number' && Number.isFinite(trainLoss) ? trainLoss : run.metrics.trainLoss;
  const vLoss = typeof valLoss === 'number' && Number.isFinite(valLoss) ? valLoss : tLoss;
  const cleanLr = typeof lr === 'number' && Number.isFinite(lr) ? lr : 0.0002;
  const cleanTput = typeof throughput === 'number' && Number.isFinite(throughput) ? throughput : run.metrics.tokensPerSec;
  const pt: MetricPoint = {
    step,
    trainLoss: tLoss,
    valLoss: vLoss,
    lr: cleanLr,
    throughput: cleanTput,
  };
  run.metrics.trainLoss = tLoss;
  run.metrics.valLoss = vLoss;
  run.metrics.perplexity = +Math.exp(vLoss).toFixed(2);
  if (typeof throughput === 'number' && Number.isFinite(throughput)) run.metrics.tokensPerSec = throughput;
  run.series.push(pt);
  if (run.series.length > 60) run.series.shift();

  if (session.mode === 'local') {
    const rootDir = session.state.connection.worktreePath;
    if (!/^[\w-]+$/.test(run.id)) {
      res.status(400).json({ error: 'Invalid run ID.' });
      return;
    }
    appendFileSafe(hubFile(rootDir, 'metrics/' + run.id + '.jsonl'), JSON.stringify(pt) + '\n');
  }
  broadcastState(session);
  res.json({ ok: true, state: session.state });
});

post('/api/cluster/mlflow/tunnel', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const nextOpen = !session.state.connection.mlflowTunnelOpen;

  if (session.mode === 'ssh') {
    if (!nextOpen) {
      try {
        await session.mlflowTunnel?.close();
        res.json({ ok: true, state: session.state });
      } catch {
        res.status(503).json({ error: 'Could not confirm the MLflow port closed. Retry or stop the SSH master.', state: session.state });
      }
      return;
    }
    if (!session.state.connection.sshConnected || !session.sshArgs) {
      res.status(503).json({ error: 'Reconnect the SSH workspace before opening MLflow.' });
      return;
    }
    try {
      if (!session.mlflowTunnel) {
        const [target] = session.sshArgs.slice(-2);
        // The tunnel shares the agent’s SSH policy and installs its own forward via the control socket.
        const tunnel = startMlflowTunnel(session.sshArgs.slice(0, -2), target, session.sshMasterSocket, () => {
          if (session.mlflowTunnel !== tunnel) return;
          session.mlflowTunnel = null;
          session.state.connection.mlflowTunnelOpen = false;
          broadcastState(session);
        });
        session.mlflowTunnel = tunnel;
      }
      const tunnel = session.mlflowTunnel;
      const url = await tunnel.ready;
      if (session.mlflowTunnel !== tunnel) throw new Error('Tunnel closed');
      session.state.connection.mlflowLocalUrl = url;
      session.state.connection.mlflowTunnelOpen = true;
      broadcastState(session);
      res.json({ ok: true, state: session.state });
    } catch {
      try {
        await session.mlflowTunnel?.close();
      } catch {
        res.status(503).json({ error: 'Could not confirm the MLflow port closed. Retry or stop the SSH master.', state: session.state });
        return;
      }
      res.status(503).json({ error: 'Could not reach an approved MLflow service on port 5000. Check the service and your cluster’s forwarding policy.', state: session.state });
    }
    return;
  }

  if (nextOpen && !await isMlflowReady(5000)) {
    res.status(503).json({
      error: 'MLflow is not ready on port 5000. Start it in your workspace with the .mlflow backend and try again.',
    });
    return;
  }

  session.state.connection.mlflowTunnelOpen = nextOpen;
  broadcastState(session);
  res.json({ ok: true, state: session.state });
});

post('/api/cluster/reconnect', requireAuth, async (req, res) => {
  const session = getCtx(req);
  if (session.mode === 'ssh') {
    try {
      const sshProc = session.sshProcess;
      if (sshProc && session.state.connection.sshConnected && !session.connectionPending) {
        try {
          await callAgent(session, 'ping');
          await refreshSshState(session);
        } catch {
          if (session.sshProcess === sshProc) {
            void closeSshProcesses(session)?.catch(() => {});
            session.state.connection.sshConnected = false;
          }
        }
      }
      await connectSsh(session);
    } catch {
      session.state.connection.sshConnected = false;
      broadcastState(session);
      res.status(502).json({ error: session.state.connection.sshError || sshAgentUnavailable, state: session.state });
      return;
    }
  } else {
    await refreshLocalState(session);
  }
  broadcastState(session);
  res.json({ ok: true, state: session.state });
});

post('/api/cluster/runs/:id/best', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const run = session.state.runs.find((r) => r.id === req.params.id);
  if (!run) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  if (session.mode === 'ssh') {
    const { recordKey, selected } = req.body ?? {};
    if (!run.recordKey || !matchesSlurmAction(run.recordKey, recordKey) || typeof selected !== 'boolean') {
      res.status(409).json({ error: 'Select the current GridHelm job attempt before marking a run.' });
      return;
    }
    try {
      const result = await callAgent(session, 'run_best', { jobId: run.jobId, recordKey, selected });
      if (typeof result.isBest !== 'boolean') throw new Error('The cluster did not confirm the best-run selection.');
      session.annotationRevision = (session.annotationRevision ?? 0) + 1;
      for (const item of session.state.runs) {
        if (item.recordKey === recordKey) item.isBest = result.isBest;
        else if (result.isBest) item.isBest = false;
      }
      broadcastState(session);
      res.json({ ok: true, state: session.state });
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : 'Could not save the best-run selection.' });
    }
    return;
  }
  const bestFile = hubFile(session.state.connection.worktreePath, 'best_run.json');
  const targetState = readJsonSafe<{ runId: string | null }>(bestFile, { runId: null }).runId !== run.id;
  for (const r of session.state.runs) r.isBest = false;
  run.isBest = targetState;
  writeJsonSafe(bestFile, { runId: targetState ? run.id : null });
  if (targetState) {
    appendActivityLocal(session, session.state.connection.user, 'marked run best:', `${run.id}`, 'results', run.id);
  }
  broadcastState(session);
  res.json({ ok: true, state: session.state });
});

post('/api/cluster/runs/:id/note', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { text, recordKey } = req.body ?? {};
  const run = session.state.runs.find((r) => r.id === req.params.id);
  if (!run) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  if (typeof text !== 'string' || !text.trim() || text.trim().length > 4000) {
    res.status(400).json({ error: 'Enter a note of 1 to 4,000 characters.' });
    return;
  }
  const note = {
    id: 'note-' + Date.now() + '-' + crypto.randomUUID(),
    author: session.state.connection.user,
    text: text.trim(),
    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  };
  if (session.mode === 'local') {
    const rootDir = session.state.connection.worktreePath;
    if (!/^[\w-]+$/.test(run.id)) {
      res.status(400).json({ error: 'Invalid run ID.' });
      return;
    }
    writeJsonSafe(hubFile(rootDir, 'run-notes/' + run.id + '/' + note.id + '.json'), note);
    run.notes = loadLocalRunNotes(rootDir, run);
  } else {
    if (!run.recordKey || !matchesSlurmAction(run.recordKey, recordKey)) {
      res.status(409).json({ error: 'Select the current GridHelm job attempt before saving a note.' });
      return;
    }
    try {
      const result = await callAgent(session, 'run_note', { jobId: run.jobId, recordKey, note });
      if (!Array.isArray(result.notes)) throw new Error('The cluster did not confirm the saved note.');
      session.annotationRevision = (session.annotationRevision ?? 0) + 1;
      const current = session.state.runs.find((item) => item.recordKey === recordKey);
      if (current) current.notes = result.notes as FileNote[];
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : 'Could not save the run note.' });
      return;
    }
  }
  broadcastState(session);
  res.json({ ok: true, state: session.state });
});

post('/api/cluster/presence', requireAuth, async (req, res) => {
  const session = getCtx(req);
  const { panel, target } = req.body ?? {};
  const validPanels: PanelId[] = ['code', 'jobs', 'results', 'team'];
  if (!validPanels.includes(panel) || typeof target !== 'string' || target.length > 256) {
    res.status(400).json({ error: 'Invalid presence payload' });
    return;
  }

  if (session.mode === 'ssh') {
    session.focusedJobId = panel === 'jobs' ? /^Job #(\d+(?:_\d+)?)$/.exec(target)?.[1]
      : panel === 'results' ? /^slurm-(\d+)$/.exec(target)?.[1] : undefined;
    callAgent(session, 'presence', { user: session.state.connection.user, panel, target }).catch(() => {});
    if (session.focusedJobId && session.visibleSseClients.size) {
      const focusedJob = session.state.jobs.find((job) => job.id === session.focusedJobId);
      if (focusedJob && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(focusedJob.state)) {
        queueFinalSshLog(session, focusedJob);
      } else {
        void refreshSshLog(session).then(() => broadcastState(session)).catch(() => {});
      }
    }
  } else {
    updatePresenceFileLocal(session.state.connection.worktreePath, session.state.connection.user, panel, target);
    session.state.team = loadLocalPresence(session.state.connection.worktreePath);
  }
  broadcastState(session);
  res.json({ ok: true });
});

post('/api/diagnose', requireAuth, (req, res) => {
  const session = getCtx(req);
  const { jobId, question } = req.body ?? {};
  const job = typeof jobId === 'string' ? session.state.jobs.find((j) => j.id === jobId) : undefined;
  const query = typeof question === 'string' ? question : '';
  const result = analyzeSlurmFailure(job, query);
  res.json(result);
});

async function startServer() {
  const httpServer = http.createServer(app);
  for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.once(signal, async () => {
      httpServer.close();
      for (const workspaceJobs of localJobsByWorkspace.values()) {
        for (const record of workspaceJobs.values()) {
          requestLocalJobCancellation(record);
        }
      }
      await Promise.allSettled(Array.from(sessions.values(), (session) => closeSshProcesses(session)));
      process.exit(status);
    });
  }

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: { server: httpServer },
      },
      appType: 'spa',
    });
    httpServer.prependListener('upgrade', (req, socket) => {
      if (!req.headers.origin || !isLocalRequest(req.headers.host, req.headers.origin, req.headers['sec-fetch-site'], PORT)) {
        socket.destroy();
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const handleError: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = error.status === 400 || error.status === 413 ? error.status : 500;
    res.status(status).json({ error: status === 500 ? 'GridHelm could not complete the request.' : 'Invalid request body.' });
  };
  app.use(handleError);

  httpServer.listen(PORT, HOST, () => {
    console.log(`GridHelm workspace server listening on http://${HOST}:${PORT}/#key=${launchKey}`);
  });
}

startServer();
