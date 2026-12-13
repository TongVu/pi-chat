import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

// No shell, filters, external diff drivers, optional index writes, or fsmonitor hook.
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], { cwd, maxBuffer: 12 * 1024 * 1024, timeout: 15000 });
  return stdout;
}

// Dashboard eligibility is pre-job work: cancellation must drain the actual
// child, not just reject a promise on AbortSignal notification. Other callers
// keep the existing Quick query behavior when no signal is supplied.
function scopeGit(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  if (!signal) return git(cwd, ...args);
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Review scope cancelled.'));
  return new Promise((resolveOutput, reject) => {
    const child = spawn('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => { failure ??= error; child.kill('SIGKILL'); };
    const abort = () => stop(new Error('Review scope cancelled.'));
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop(new Error('Review scope timed out.')), 15000);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 12 * 1024 * 1024) stop(new Error('Review scope output limit exceeded.'));
      else if (!failure) chunks.push(chunk);
    });
    child.once('error', error => { failure ??= error; });
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (failure || signal.aborted) reject(failure ?? new Error('Review scope cancelled.'));
      else if (code !== 0) reject(new Error('Git could not inspect review scope.'));
      else resolveOutput(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

export async function reviewScope(cwd: string, { signal }: { signal?: AbortSignal } = {}) {
  const read = (cwd: string, ...args: string[]) => scopeGit(cwd, args, signal);
  const root = (await read(cwd, 'rev-parse', '--show-toplevel')).trimEnd();
  const branch = (await read(root, 'branch', '--show-current')).trim() || 'detached HEAD';
  const remote = (await read(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').catch(() => '')).trim();
  for (const ref of [...new Set([remote, 'main', 'master', 'HEAD'].filter(Boolean))]) {
    const base = (await read(root, 'merge-base', 'HEAD', ref).catch(() => '')).trim();
    if (base) return { root, branch, ref, base };
  }
  throw new Error('Verify agent needs a Git worktree with at least one commit.');
}

export async function reviewQuery(cwd: string, action: string, path = '', offset = 0) {
  const { root, branch, ref, base } = await reviewScope(cwd);
  const start = Math.max(0, Math.trunc(offset));
  const page = (text: string) => text.slice(start, start + 24000) + (text.length > start + 24000 ? `\n[Continue at offset ${start + 24000}]` : '');
  if (action === 'scope') return page(`Worktree: ${root}\nBranch: ${branch}\nBase: ${ref} (${base})\nIncludes staged, unstaged and non-ignored untracked files.\n` + await git(root, 'diff', '--no-ext-diff', '--no-textconv', '--name-status', base, '--') + await git(root, 'ls-files', '--others', '--exclude-standard'));
  if (action === 'files') return page(await git(root, 'ls-files', '--cached', '--others', '--exclude-standard'));
  if (!path || path.startsWith('/') || path.split('/').some(p => !p || p === '.' || p === '..' || p === '.git')) throw new Error('Choose a repository-relative file.');
  if (action === 'diff') return page(await git(root, 'diff', '--no-ext-diff', '--no-textconv', base, '--', path));
  if (action !== 'read' || !(await git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', path)).split('\0').includes(path)) throw new Error('Not a reviewable repository file.');
  const file = resolve(root, path);
  if (await realpath(file) !== file || !file.startsWith(root + sep)) throw new Error('Symlinks are not reviewable.');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Not a regular file.');
    const buffer = Buffer.alloc(24001);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    if (buffer.subarray(0, bytesRead).includes(0)) throw new Error('Binary file omitted.');
    return buffer.toString('utf8', 0, Math.min(24000, bytesRead)) + (bytesRead > 24000 ? `\n[Continue at offset ${start + 24000}]` : '');
  } finally { await handle.close(); }
}
