package config

import (
	"errors"
	"flag"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestLoadDefaults(t *testing.T) {
	// No args, no env: the built-in defaults the deployment relies on.
	c, err := Load(nil)
	if err != nil {
		t.Fatalf("Load(nil) error: %v", err)
	}
	if c.Addr != "" || c.UserHeader != DefaultUserHeader || c.PolicyPath != "" {
		t.Errorf("defaults = addr %q, user-header %q, policy %q", c.Addr, c.UserHeader, c.PolicyPath)
	}
	if c.PolicyReloadInterval != 10*time.Second || c.Resync != 10*time.Minute {
		t.Errorf("default durations = reload %v, resync %v", c.PolicyReloadInterval, c.Resync)
	}
}

func TestLoadHelpReturnsErrHelp(t *testing.T) {
	// main distinguishes "-h was requested" (clean exit, no ERROR log) from a real config
	// failure by this sentinel — ContinueOnError must keep surfacing it unwrapped-or-wrapped.
	if _, err := Load([]string{"-h"}); !errors.Is(err, flag.ErrHelp) {
		t.Errorf("Load(-h) error = %v, want flag.ErrHelp", err)
	}
}

func TestLoadFlagsOverrideEnv(t *testing.T) {
	// Env sets a default; an explicit flag must win over it.
	t.Setenv("KD_ADDR", ":7000")
	t.Setenv("KD_POLICY", "/etc/kd/policy.yaml")
	c, err := Load([]string{"-addr", ":8080", "-dev-user", "alice", "-skip-kinds", "leases, jobs", "-eager-kinds", "pods"})
	if err != nil {
		t.Fatalf("Load error: %v", err)
	}
	if c.Addr != ":8080" {
		t.Errorf("addr = %q, want :8080 (flag overrides KD_ADDR)", c.Addr)
	}
	if c.PolicyPath != "/etc/kd/policy.yaml" {
		t.Errorf("policy = %q, want /etc/kd/policy.yaml (from env, no flag given)", c.PolicyPath)
	}
	if c.DevUser != "alice" {
		t.Errorf("dev-user = %q, want alice", c.DevUser)
	}
	if len(c.SkipKinds) != 2 || c.SkipKinds[0] != "leases" || c.SkipKinds[1] != "jobs" {
		t.Errorf("skip-kinds = %v, want [leases jobs] (CSV trimmed)", c.SkipKinds)
	}
	if len(c.EagerKinds) != 1 || c.EagerKinds[0] != "pods" {
		t.Errorf("eager-kinds = %v, want [pods]", c.EagerKinds)
	}
}

func TestLoadParsesTrustedProxies(t *testing.T) {
	c, err := Load([]string{"-trusted-proxies", "10.0.0.0/8,192.168.0.0/16"})
	if err != nil {
		t.Fatalf("Load error: %v", err)
	}
	if len(c.TrustedProxies) != 2 {
		t.Errorf("trusted proxies = %v, want 2 prefixes", c.TrustedProxies)
	}
	// An invalid CIDR is a hard error — kd must not silently start trusting nothing/everything.
	if _, err := Load([]string{"-trusted-proxies", "not-a-cidr"}); err == nil {
		t.Error("Load with an invalid trusted-proxies CIDR should error")
	}
}

func TestSplitCSV(t *testing.T) {
	cases := map[string][]string{
		"a,b,c":        {"a", "b", "c"},
		" a , b ,c ":   {"a", "b", "c"}, // trims surrounding space
		"a,,b":         {"a", "b"},      // drops empty entries
		",":            nil,             // only separators → nothing
		"   ":          nil,             // blank → nothing
		"":             nil,
		"single":       {"single"},
		"alice, bob ,": {"alice", "bob"},
	}
	for in, want := range cases {
		got := splitCSV(in)
		if len(got) != len(want) {
			t.Errorf("splitCSV(%q) = %v, want %v", in, got, want)
			continue
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("splitCSV(%q) = %v, want %v", in, got, want)
				break
			}
		}
	}
}

func TestParsePrefixes(t *testing.T) {
	got, err := parsePrefixes(" 10.0.0.0/8 , 192.168.0.0/16 ,")
	if err != nil {
		t.Fatalf("parsePrefixes(valid) error: %v", err)
	}
	if len(got) != 2 || got[0].String() != "10.0.0.0/8" || got[1].String() != "192.168.0.0/16" {
		t.Errorf("parsePrefixes = %v, want [10.0.0.0/8 192.168.0.0/16] (trimmed, empty tail dropped)", got)
	}

	if got, err := parsePrefixes("  "); err != nil || got != nil {
		t.Errorf("parsePrefixes(blank) = (%v, %v), want (nil, nil)", got, err)
	}

	// A non-CIDR value is a configuration error the operator must see, not a silent drop.
	if _, err := parsePrefixes("10.0.0.0/8,not-a-cidr"); err == nil {
		t.Error("parsePrefixes(invalid CIDR) should error, not skip")
	}
}

func TestEnvOr(t *testing.T) {
	const key = "KD_TEST_ENVOR"
	if got := envOr(key, "fallback"); got != "fallback" {
		t.Errorf("envOr(unset) = %q, want fallback", got)
	}
	t.Setenv(key, "explicit")
	if got := envOr(key, "fallback"); got != "explicit" {
		t.Errorf("envOr(set) = %q, want explicit", got)
	}
	// An explicitly-empty env var wins over the fallback (LookupEnv distinguishes set-empty from unset).
	t.Setenv(key, "")
	if got := envOr(key, "fallback"); got != "" {
		t.Errorf("envOr(set-empty) = %q, want \"\" (set-empty overrides fallback)", got)
	}
}

func TestLoadDurationOverridesAreIndependent(t *testing.T) {
	t.Setenv("KD_POLICY_RELOAD_INTERVAL", "bad")
	t.Setenv("KD_RESYNC", "bad")
	for _, tc := range []struct {
		args []string
		key  string
	}{{nil, "KD_POLICY_RELOAD_INTERVAL"}, {[]string{"-policy-reload-interval=5s"}, "KD_RESYNC"}} {
		if _, err := Load(tc.args); err == nil || !strings.Contains(err.Error(), tc.key) {
			t.Errorf("Load(%v): want error for %s, got %v", tc.args, tc.key, err)
		}
	}
}

func TestLoadDurationEnv(t *testing.T) {
	for _, tc := range []struct {
		key, flag string
		value     func(Config) time.Duration
	}{
		{"KD_RESYNC", "-resync", func(c Config) time.Duration { return c.Resync }},
		{"KD_POLICY_RELOAD_INTERVAL", "-policy-reload-interval", func(c Config) time.Duration { return c.PolicyReloadInterval }},
	} {
		t.Run(tc.key, func(t *testing.T) {
			t.Setenv(tc.key, "90s")
			c, err := Load(nil)
			if err != nil || tc.value(c) != 90*time.Second {
				t.Fatalf("valid env: duration=%v err=%v", tc.value(c), err)
			}
			for _, bad := range []string{"10", ""} {
				t.Setenv(tc.key, bad)
				if _, err := Load(nil); err == nil || !strings.Contains(err.Error(), tc.key) {
					t.Errorf("%s=%q: want error naming the variable, got %v", tc.key, bad, err)
				}
			}
			c, err = Load([]string{tc.flag, "2s"})
			if err != nil || tc.value(c) != 2*time.Second {
				t.Errorf("flag override: duration=%v err=%v", tc.value(c), err)
			}
		})
	}
}

func TestEffectiveDevUser(t *testing.T) {
	cidr := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}

	tests := []struct {
		name      string
		cfg       Config
		inCluster bool
		wantUser  string
	}{
		{
			name:      "local, nothing configured: auto-enables dev",
			cfg:       Config{UserHeader: DefaultUserHeader},
			inCluster: false,
			wantUser:  AutoDevUser,
		},
		{
			name:      "in-cluster: never auto-enables",
			cfg:       Config{UserHeader: DefaultUserHeader},
			inCluster: true,
			wantUser:  "",
		},
		{
			name:      "explicit dev-user always wins over auto",
			cfg:       Config{UserHeader: DefaultUserHeader, DevUser: "alice"},
			inCluster: false,
			wantUser:  "alice",
		},
		{
			name:      "explicit dev-user respected in-cluster too",
			cfg:       Config{UserHeader: DefaultUserHeader, DevUser: "alice"},
			inCluster: true,
			wantUser:  "alice",
		},
		{
			name:      "trusted-proxies set: suppresses auto (real proxy assumed)",
			cfg:       Config{UserHeader: DefaultUserHeader, TrustedProxies: cidr},
			inCluster: false,
			wantUser:  "",
		},
		{
			name:      "non-default user-header: suppresses auto",
			cfg:       Config{UserHeader: "X-Auth-User"},
			inCluster: false,
			wantUser:  "",
		},
		{
			name:      "groups-header set: suppresses auto",
			cfg:       Config{UserHeader: DefaultUserHeader, GroupsHeader: "X-Forwarded-Groups"},
			inCluster: false,
			wantUser:  "",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if user := tt.cfg.EffectiveDevUser(tt.inCluster); user != tt.wantUser {
				t.Errorf("EffectiveDevUser(%v) = %q, want %q", tt.inCluster, user, tt.wantUser)
			}
		})
	}
}

func TestLoadPolicyReloadInterval(t *testing.T) {
	t.Setenv("KD_POLICY", "policy.yaml")
	t.Setenv("KD_POLICY_RELOAD_INTERVAL", "0")
	for _, args := range [][]string{nil, {"-policy-reload-interval", "-1s"}} {
		if _, err := Load(args); err == nil {
			t.Errorf("Load(%v) accepted a nonpositive policy reload interval", args)
		}
	}
	for _, args := range [][]string{{"-policy="}, {"--version"}} {
		if _, err := Load(args); err != nil {
			t.Errorf("Load(%v) rejected an unused policy reload interval: %v", args, err)
		}
	}
	c, err := Load([]string{"-policy-reload-interval", "1ns", "-resync", "0"})
	if err != nil || c.PolicyReloadInterval != time.Nanosecond || c.Resync != 0 {
		t.Errorf("positive reload interval with zero resync: reload=%v resync=%v err=%v", c.PolicyReloadInterval, c.Resync, err)
	}
}

func TestListenAddr(t *testing.T) {
	for _, tc := range []struct{ addr, devUser, want string }{
		{"", AutoDevUser, "127.0.0.1:9123"}, {"", "", ":9123"}, {":8123", AutoDevUser, ":8123"},
	} {
		if got := (Config{Addr: tc.addr}).ListenAddr(tc.devUser); got != tc.want {
			t.Errorf("ListenAddr(%q, %q) = %q, want %q", tc.addr, tc.devUser, got, tc.want)
		}
	}
}
