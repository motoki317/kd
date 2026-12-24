// Package config loads kd's settings from flags. Most flags have a KD_-prefixed environment fallback.
package config

import (
	"flag"
	"fmt"
	"log/slog"
	"net/netip"
	"os"
	"strings"
	"time"

	"github.com/motoki317/kd/internal/clilog"
	"github.com/motoki317/kd/internal/kube/store"
)

// EffectiveDevUser treats any other header as a sign of a real proxy.
const DefaultUserHeader = "X-Forwarded-User"

const AutoDevUser = "dev"

type Config struct {
	Addr string

	Version bool

	UserHeader      string
	GroupsHeader    string
	GroupsDelimiter string
	TrustedProxies  []netip.Prefix
	DevUser         string // non-empty bypasses proxy authentication

	PolicyPath           string
	PolicyReloadInterval time.Duration

	Kubeconfig string
	Resync     time.Duration
	SkipKinds  []string
	EagerKinds []string

	PprofAddr string

	LogLevel  slog.Level
	LogFormat clilog.Format
}

func Load(args []string) (Config, error) {
	fs := flag.NewFlagSet("kd", flag.ContinueOnError)
	var (
		c              Config
		trustedProxies string
		skipKinds      string
		eagerKinds     string
		logLevel       string
		logFormat      string
	)
	invalidDurationEnv := make(map[string]error)
	durationVar := func(p *time.Duration, name, env string, fallback time.Duration, usage string) {
		if raw, ok := os.LookupEnv(env); ok {
			if d, err := time.ParseDuration(raw); err != nil {
				invalidDurationEnv[name] = fmt.Errorf("config: %s: %w", env, err)
			} else {
				fallback = d
			}
		}
		fs.DurationVar(p, name, fallback, usage)
	}
	fs.BoolVar(&c.Version, "version", false, "print the build version and commit, then exit")
	fs.StringVar(&c.Addr, "addr", envOr("KD_ADDR", ""), "HTTP listen address (default 127.0.0.1:9123 in dev mode, otherwise :9123)")
	fs.StringVar(&c.UserHeader, "user-header", envOr("KD_USER_HEADER", DefaultUserHeader), "request header carrying the authenticated username")
	fs.StringVar(&c.GroupsHeader, "groups-header", envOr("KD_GROUPS_HEADER", ""), "optional request header carrying the user's groups")
	fs.StringVar(&c.GroupsDelimiter, "groups-delimiter", envOr("KD_GROUPS_DELIMITER", ","), "delimiter splitting the groups header value")
	fs.StringVar(&trustedProxies, "trusted-proxies", envOr("KD_TRUSTED_PROXIES", ""), "comma-separated CIDRs allowed to assert the identity header (empty = trust all)")
	fs.StringVar(&c.DevUser, "dev-user", envOr("KD_DEV_USER", ""), "inject a fixed identity and skip header/proxy checks (local dev)")
	fs.StringVar(&c.PolicyPath, "policy", envOr("KD_POLICY", ""), "path to the policy.yaml authorization file (empty = every authenticated user may read everything)")
	durationVar(&c.PolicyReloadInterval, "policy-reload-interval", "KD_POLICY_RELOAD_INTERVAL", 10*time.Second, "how often to poll the policy file for changes")
	fs.StringVar(&c.Kubeconfig, "kubeconfig", "", "path to one kubeconfig (empty = KUBECONFIG file list, then in-cluster, then ~/.kube/config)")
	durationVar(&c.Resync, "resync", "KD_RESYNC", 10*time.Minute, "informer resync period")
	fs.StringVar(&skipKinds, "skip-kinds", envOr("KD_SKIP_KINDS", ""), "comma-separated extra resource names to skip from eager informer startup, on top of the built-in defaults ("+strings.Join(store.DefaultSkipKinds, ", ")+")")
	fs.StringVar(&eagerKinds, "eager-kinds", envOr("KD_EAGER_KINDS", ""), "comma-separated resource names to force-include in eager startup, overriding both --skip-kinds and the built-in defaults")
	fs.StringVar(&c.PprofAddr, "pprof-addr", envOr("KD_PPROF_ADDR", ""), "if set, serve net/http/pprof on this address for diagnostics (empty = disabled)")
	fs.StringVar(&logLevel, "log-level", envOr("KD_LOG_LEVEL", "info"), "log verbosity: debug, info, warn, or error")
	fs.StringVar(&logFormat, "log-format", envOr("KD_LOG_FORMAT", "auto"), "log format: auto (color when stderr is a terminal, else text), console, text, or json")

	if err := fs.Parse(args); err != nil {
		return Config{}, err
	}

	if !c.Version && c.PolicyPath != "" && c.PolicyReloadInterval <= 0 {
		return Config{}, fmt.Errorf("config: policy-reload-interval must be positive, got %s", c.PolicyReloadInterval)
	}

	prefixes, err := parsePrefixes(trustedProxies)
	if err != nil {
		return Config{}, err
	}
	c.TrustedProxies = prefixes
	c.SkipKinds = splitCSV(skipKinds)
	c.EagerKinds = splitCSV(eagerKinds)
	if c.LogLevel, err = clilog.ParseLevel(logLevel); err != nil {
		return Config{}, err
	}
	if c.LogFormat, err = clilog.ParseFormat(logFormat); err != nil {
		return Config{}, err
	}
	fs.Visit(func(f *flag.Flag) { delete(invalidDurationEnv, f.Name) })
	var envErr error
	fs.VisitAll(func(f *flag.Flag) {
		if envErr == nil {
			envErr = invalidDurationEnv[f.Name]
		}
	})
	if envErr != nil {
		return Config{}, envErr
	}
	return c, nil
}

// EffectiveDevUser enables dev mode outside a cluster unless a proxy setting differs from its default. An
// explicit default --user-header does not count, so kd behind a proxy there needs --trusted-proxies.
func (c Config) EffectiveDevUser(inCluster bool) string {
	if c.DevUser != "" {
		return c.DevUser
	}
	if inCluster || c.authConfigured() {
		return ""
	}
	return AutoDevUser
}

func (c Config) authConfigured() bool {
	return len(c.TrustedProxies) > 0 || c.UserHeader != DefaultUserHeader || c.GroupsHeader != ""
}

func splitCSV(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func parsePrefixes(csv string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, part := range splitCSV(csv) {
		p, err := netip.ParsePrefix(part)
		if err != nil {
			return nil, fmt.Errorf("config: invalid trusted-proxy CIDR %q: %w", part, err)
		}
		out = append(out, p)
	}
	return out, nil
}

func envOr(key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return fallback
}

// ListenAddr keeps a fixed development identity off the LAN unless the operator opts in.
func (c Config) ListenAddr(devUser string) string {
	if c.Addr != "" {
		return c.Addr
	}
	if devUser != "" {
		return "127.0.0.1:9123"
	}
	return ":9123"
}
