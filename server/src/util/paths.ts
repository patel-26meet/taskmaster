import { isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * The path in its normal form (every `.` and `..` worked out, doubled separators single, none at the end) when it is an absolute path to
 * something inside `dir`, else null: a relative path, `dir` itself, a path that gets out of `dir` by `..`, a sibling whose name only begins
 * like `dir` (`projects-old` is not inside `projects`). The check is on the names; it does not follow symbolic links.
 *
 * What to open afterwards is the normal form, not the path as it was given. A `..` that comes after a symbolic link names something else
 * on disk than it does on the page (`projects/link/../x` is `projects/x` to a reader, and whatever is beside the target of `link` to the
 * file system), so that the path that was checked and the file that is opened could otherwise be two different files.
 */
export function resolveInside(dir: string, path: string): string | null {
  if (!isAbsolute(path)) return null;
  const normal = resolve(path);
  const from = relative(resolve(dir), normal);
  // '' is `dir` itself; a way out is `..` or `../...` (a name that begins with two dots is a name); another drive is an absolute path.
  const inside = from !== '' && from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from);
  return inside ? normal : null;
}

// What an id may be to name a file of ours (a saved summary, a subagent's transcript): a letter or a digit, then letters, digits, dots, underscores and
// hyphens. No separator and no leading dot, so no id takes a path out of its directory.
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Whether `id` can be part of the name of a file of ours: a session id or an agent id, which may have come in a request made by anything on the machine. */
export function isFileId(id: string): boolean {
  return FILE_ID.test(id);
}
