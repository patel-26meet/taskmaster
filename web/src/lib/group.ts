/** A session that runs in the workspace root itself has the repo ".", which reads better as a name. */
export function repoLabel(repo: string): string {
  return repo === '.' ? 'workspace root' : repo
}
