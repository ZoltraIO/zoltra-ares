// Process, HTTP and polling helpers for the P12 local continuity harness.
// Only synthetic loopback children spawned by the harness are ever signalled.
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

export type SpawnedProcess = {
  name: string;
  child: ChildProcess;
  pid: number;
  ready: Record<string, unknown>;
  readyLine: string;
  logPath: string;
  exitedFlag: boolean;
  exit: { code: number | null; signal: NodeJS.Signals | null } | null;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function logTail(path: string, lines = 25): string {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').slice(-lines).join('\n');
  } catch {
    return '<no log>';
  }
}

export async function spawnReady(options: {
  name: string;
  script: string;
  configPath: string;
  logPath: string;
  readyPrefix: string;
  timeoutMs?: number;
}): Promise<SpawnedProcess> {
  const { name, script, configPath, logPath, readyPrefix, timeoutMs = 15000 } = options;
  appendFileSync(logPath, `# spawn ${name} ${new Date().toISOString()} script=${script}\n`, { mode: 0o600 });
  const child = spawn(process.execPath, [script, configPath], {
    env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!child.pid) throw new Error(`${name}: spawn returned no pid`);
  const pid = child.pid;
  let readyResolved = false;
  let resolveReady!: (value: Record<string, unknown>) => void;
  let rejectReady!: (error: Error) => void;
  const readyPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let readyLine = '';
  let stdoutBuffer = '';
  let stderrBuffer = '';
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let resolveExit!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    resolveExit = resolve;
  });

  const handleLine = (line: string, source: 'stdout' | 'stderr') => {
    appendFileSync(logPath, `[${source}] ${line}\n`, { mode: 0o600 });
    if (source === 'stdout' && line.startsWith(readyPrefix + ' ') && !readyResolved) {
      try {
        const parsed = JSON.parse(line.slice(readyPrefix.length + 1)) as Record<string, unknown>;
        readyResolved = true;
        readyLine = line;
        resolveReady(parsed);
      } catch (error) {
        rejectReady(new Error(`${name}: invalid ${readyPrefix} line: ${String(error)}`));
      }
    }
  };

  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    let newline = stdoutBuffer.indexOf('\n');
    while (newline !== -1) {
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      handleLine(line, 'stdout');
      newline = stdoutBuffer.indexOf('\n');
    }
  });
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => {
    stderrBuffer += chunk;
    let newline = stderrBuffer.indexOf('\n');
    while (newline !== -1) {
      const line = stderrBuffer.slice(0, newline);
      stderrBuffer = stderrBuffer.slice(newline + 1);
      handleLine(line, 'stderr');
      newline = stderrBuffer.indexOf('\n');
    }
  });

  const record: SpawnedProcess = {
    name, child, pid, ready: {}, readyLine, logPath, exitedFlag: false, exit: null, exited,
  };
  child.once('exit', (code, signal) => {
    if (stdoutBuffer) handleLine(stdoutBuffer, 'stdout');
    if (stderrBuffer) handleLine(stderrBuffer, 'stderr');
    stdoutBuffer = '';
    stderrBuffer = '';
    exitInfo = { code, signal };
    record.exitedFlag = true;
    record.exit = exitInfo;
    resolveExit(exitInfo);
    appendFileSync(logPath, `# exit ${name} pid=${pid} code=${code} signal=${signal} at=${new Date().toISOString()}\n`,
      { mode: 0o600 });
    if (!readyResolved) {
      rejectReady(new Error(`${name}: exited before ready (code=${code} signal=${signal})\n${logTail(logPath)}`));
    }
  });
  child.once('error', (error) => {
    if (!readyResolved) rejectReady(new Error(`${name}: ${error.message}`));
  });

  let timer: NodeJS.Timeout | undefined;
  try {
    const ready = await Promise.race([
      readyPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(
          `${name}: timeout waiting for ${readyPrefix}\n${logTail(logPath)}`)), timeoutMs);
      }),
    ]);
    record.ready = ready;
    return record;
  } catch (error) {
    if (!record.exitedFlag) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function stopProcess(
  proc: SpawnedProcess, signal: NodeJS.Signals = 'SIGTERM', timeoutMs = 5000,
): Promise<{ pid: number; name: string; signal_requested: NodeJS.Signals; forced_kill: boolean;
  code: number | null; signal: NodeJS.Signals | null }> {
  if (proc.exitedFlag) {
    return {
      pid: proc.pid, name: proc.name, signal_requested: signal, forced_kill: false,
      code: proc.exit?.code ?? null, signal: proc.exit?.signal ?? null,
    };
  }
  proc.child.kill(signal);
  let forced = false;
  const result = await Promise.race([
    proc.exited,
    sleep(timeoutMs).then(() => 'timeout' as const),
  ]);
  if (result === 'timeout') {
    forced = true;
    proc.child.kill('SIGKILL');
    await proc.exited;
  }
  return {
    pid: proc.pid, name: proc.name, signal_requested: signal, forced_kill: forced,
    code: proc.exit?.code ?? null, signal: proc.exit?.signal ?? null,
  };
}

export async function killProcess(proc: SpawnedProcess): Promise<{
  pid: number; name: string; signal: 'SIGKILL'; code: number | null; signal_received: NodeJS.Signals | null;
}> {
  if (!proc.exitedFlag) proc.child.kill('SIGKILL');
  await proc.exited;
  return {
    pid: proc.pid, name: proc.name, signal: 'SIGKILL',
    code: proc.exit?.code ?? null, signal_received: proc.exit?.signal ?? null,
  };
}

export async function waitFor<T>(
  condition: () => T | Promise<T>, options: { timeoutMs: number; intervalMs?: number; label: string },
): Promise<NonNullable<T>> {
  const { timeoutMs, intervalMs = 100, label } = options;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await condition();
      if (value) return value as NonNullable<T>;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timeout waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`);
    }
    await sleep(intervalMs);
  }
}

export async function waitForMarker(
  path: string, timeoutMs = 10000,
): Promise<Record<string, unknown>> {
  return waitFor(() => {
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  }, { timeoutMs, intervalMs: 40, label: `marker ${path}` });
}

export async function requestJson(
  method: 'GET' | 'POST', url: string,
  options: { token?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<{ status: number; body: any; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10000);
  try {
    const headers: Record<string, string> = {
      accept: 'application/json', connection: 'close',
    };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    let payload: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(options.body);
    }
    const response = await fetch(url, {
      method, headers, body: payload, signal: controller.signal,
    });
    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try { body = JSON.parse(text); } catch { body = text; }
    }
    return { status: response.status, body, text };
  } finally {
    clearTimeout(timer);
  }
}

export function assertNoReservedPort(url: string): void {
  if (/:(3101|3102)(\/|$|\?)/.test(url)) {
    throw new Error(`reserved live-proof port in ${url}`);
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
