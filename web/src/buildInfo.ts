import type { BuildInfo } from './api'

// Off-tag versions can already contain the commit hash, making a second chip redundant.
export function showCommitChip(build: BuildInfo): boolean {
  const { version, commit } = build
  if (!commit || commit === 'unknown') return false
  return !version.includes(commit.slice(0, 7))
}
