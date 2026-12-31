/**
 * What a push of a commit would publish: every version of every file in the commits the remote does not have yet, their
 * names, and the messages. The tip alone is not enough: a value written in one commit and taken out in the next is published too.
 */
import { spawnSync } from 'node:child_process';

/** Contents are read this much at a time. */
const CHUNK_BYTES = 128 * 1024 * 1024;

function git(cwd, args, input) {
  const res = spawnSync('git', args, { cwd, input, maxBuffer: 2 ** 31 - 1, windowsHide: true });
  if (res.status !== 0) throw new Error(`git ${args[0]} failed: ${res.error?.message ?? res.stderr.toString('utf8').trim()}`);
  return res.stdout;
}

/** The commits the remote's own list names, as far as they are known here. Tracking branches may be out of date; this is not. */
function publishedCommits(cwd) {
  const ids = [...new Set(git(cwd, ['ls-remote', 'origin']).toString('utf8').split('\n').map((l) => l.split('\t')[0]).filter(Boolean))];
  const known = git(cwd, ['cat-file', '--batch-check=%(objecttype) %(objectname)'], `${ids.join('\n')}\n`).toString('utf8').split('\n');
  return known.filter((l) => l.startsWith('commit ') || l.startsWith('tag ')).map((l) => l.split(' ')[1]);
}

/**
 * Of the commits that are new: `objects`, the name and contents of each file version and message, and `names`, every path they
 * touch. (Not the paths of the objects: a file that only moves has no new version, and one version is listed under one path.)
 */
export function unpublished(cwd, commit) {
  const range = [commit, '--not', ...publishedCommits(cwd)];
  const names = [...new Set(git(cwd, ['log', '-m', '--root', '--no-renames', '--name-only', '--format=', '-z', ...range]).toString('utf8').split('\0').filter(Boolean))];
  const listed = git(cwd, ['rev-list', '--objects', ...range]);
  const sizes = git(cwd, ['cat-file', '--batch-check=%(objecttype) %(objectname) %(objectsize) %(rest)'], listed).toString('utf8').split('\n');
  const wanted = sizes
    .map((l) => /^(blob|commit) (\S+) (\d+) ?(.*)$/.exec(l))
    .filter(Boolean)
    .map(([, type, id, size, name]) => ({ id, size: Number(size), name: type === 'commit' ? `commit ${id.slice(0, 10)}` : `${name} (version ${id.slice(0, 10)})`, path: name }));
  return { names, objects: read(cwd, wanted) };
}

function* read(cwd, wanted) {
  for (let from = 0; from < wanted.length; ) {
    let to = from;
    let bytes = 0;
    do bytes += wanted[to++].size;
    while (to < wanted.length && bytes + wanted[to].size <= CHUNK_BYTES);
    const out = git(cwd, ['cat-file', '--batch'], wanted.slice(from, to).map((w) => `${w.id}\n`).join(''));
    let at = 0;
    for (const w of wanted.slice(from, to)) {
      const start = out.indexOf(10, at) + 1;
      yield { name: w.name, path: w.path, data: out.subarray(start, start + w.size) };
      at = start + w.size + 1;
    }
    from = to;
  }
}
