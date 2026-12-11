// Only the verb list signals wildcard access; a non-resource URL can contain its own wildcard.
export function ruleHasWildcardVerb(rule: string): boolean {
  const i = rule.lastIndexOf(': ')
  if (i < 0) return false
  return rule
    .slice(i + 2)
    .split(', ')
    .includes('*')
}
