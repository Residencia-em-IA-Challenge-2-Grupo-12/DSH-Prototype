import { execFileSync } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

const within = (root, candidate) => candidate === root || candidate.startsWith(root + path.sep);
const gitError = message => Object.assign(new Error(message), { code: 'ISSUE_83_OUTPUT_PATH' });
const hasGitComponent = value => value.split(path.sep).some(part => part.toLowerCase() === '.git');

async function canonicalPath(candidate) {
  try {
    return await realpath(candidate);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const entry = await lstat(candidate).catch(failure => {
      if (failure.code !== 'ENOENT') throw failure;
      return null;
    });
    if (entry) throw gitError('Output path contains an unresolved link');
    return path.join(await canonicalPath(path.dirname(candidate)), path.basename(candidate));
  }
}

export async function outsideGitPath(value, repoRoot) {
  if (typeof value !== 'string' || !value.trim()) throw gitError('Output and budget paths must be nonempty');
  if (hasGitComponent(value)) throw gitError('Output and budget paths must be outside .git/');
  const candidate = await canonicalPath(path.resolve(value));
  const gitDirectories = await Promise.all(['--git-dir', '--git-common-dir'].map(flag => {
    const directory = execFileSync('git', ['rev-parse', '--path-format=absolute', flag], { cwd: repoRoot, encoding: 'utf8' }).trim();
    return realpath(directory);
  }));
  if (hasGitComponent(candidate) || gitDirectories.some(directory => within(directory, candidate))) {
    throw gitError('Output and budget paths must be outside .git/');
  }
  return candidate;
}
