// Package kubeconfig lists the contexts of the merged kubeconfig and builds a rest.Config for each.
package kubeconfig

import (
	"fmt"
	"sort"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

// Loader keeps the context list from startup, so a new context needs a restart.
type Loader struct {
	rules    *clientcmd.ClientConfigLoadingRules
	contexts []string
	current  string
}

// Load uses kubectl's loading rules (KUBECONFIG, then ~/.kube/config) when explicitPath is empty.
func Load(explicitPath string) (*Loader, error) {
	rules := clientcmd.NewDefaultClientConfigLoadingRules()
	if explicitPath != "" {
		rules.ExplicitPath = explicitPath
	}
	cfg, err := rules.Load()
	if err != nil {
		return nil, fmt.Errorf("kubeconfig: load: %w", err)
	}
	// client-go loads a missing default kubeconfig as an empty config, which would fail later with an unclear error.
	if len(cfg.Contexts) == 0 {
		return nil, fmt.Errorf(
			"kubeconfig: no contexts found (looked at %v): not running in a cluster, so kd needs a kubeconfig — set --kubeconfig or KUBECONFIG, or create ~/.kube/config",
			rules.GetLoadingPrecedence(),
		)
	}
	names := make([]string, 0, len(cfg.Contexts))
	for name := range cfg.Contexts {
		names = append(names, name)
	}
	sort.Strings(names)
	return &Loader{rules: rules, contexts: names, current: cfg.CurrentContext}, nil
}

func (l *Loader) Contexts() []string { return l.contexts }

// Current may be empty.
func (l *Loader) Current() string { return l.current }

// RESTConfig uses the current-context when contextName is empty.
func (l *Loader) RESTConfig(contextName string) (*rest.Config, error) {
	overrides := &clientcmd.ConfigOverrides{}
	if contextName != "" {
		overrides.CurrentContext = contextName
	}
	cfg, err := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(l.rules, overrides).ClientConfig()
	if err != nil {
		return nil, fmt.Errorf("kubeconfig: build rest config for context %q: %w", contextName, err)
	}
	return cfg, nil
}
