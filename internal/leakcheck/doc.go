// Package leakcheck fails when a tracked file names a real cluster, context, or cloud account. It takes the
// names from the local kubeconfig and .leakcheck, and skips where neither has any. See AGENTS.md.
package leakcheck
