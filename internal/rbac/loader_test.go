package rbac

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"
)

const aliceAdminYAML = "users:\n  alice: [admin]\n"

func TestLoadFile(t *testing.T) {
	t.Run("empty path yields the built-in default policy", func(t *testing.T) {
		p, err := LoadFile("")
		if err != nil {
			t.Fatalf("LoadFile: %v", err)
		}
		if !NewEnforcer(p).Enforce("anyone", nil, "default", "pods", "get") {
			t.Error("expected the viewer default to allow get")
		}
	})

	t.Run("reads and parses a policy file", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "policy.yaml")
		if err := os.WriteFile(path, []byte(aliceAdminYAML), 0o600); err != nil {
			t.Fatal(err)
		}
		p, err := LoadFile(path)
		if err != nil {
			t.Fatalf("LoadFile: %v", err)
		}
		if !NewEnforcer(p).Enforce("alice", nil, "any", "secrets", "delete") {
			t.Error("expected alice to be admin from the loaded file")
		}
	})

	t.Run("missing file is an error", func(t *testing.T) {
		if _, err := LoadFile(filepath.Join(t.TempDir(), "nope.yaml")); err == nil {
			t.Error("expected error for missing file")
		}
	})
}

func userPodsGetYAML(user string) string {
	return `
defaultRoles: []
roles:
  pods-get:
    allow:
      - namespaces: [default]
        resources: [pods]
        actions: [get]
users:
  ` + user + `: [pods-get]
`
}

func TestReloadIfChanged(t *testing.T) {
	path := filepath.Join(t.TempDir(), "policy.yaml")
	if err := os.WriteFile(path, []byte(userPodsGetYAML("alice")), 0o600); err != nil {
		t.Fatal(err)
	}

	e := mustEnforcer(t, "defaultRoles: []")
	fr := &fileReloader{path: path, enforcer: e}

	changed, err := fr.reloadIfChanged()
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if !changed {
		t.Fatal("expected first reload to report a change")
	}
	if !e.Enforce("alice", nil, "default", "pods", "get") {
		t.Error("expected alice allowed after first reload")
	}

	if changed, _ := fr.reloadIfChanged(); changed {
		t.Error("expected no change on unmodified file")
	}

	if err := os.WriteFile(path, []byte(userPodsGetYAML("bob")), 0o600); err != nil {
		t.Fatal(err)
	}
	changed, err = fr.reloadIfChanged()
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if !changed {
		t.Fatal("expected reload after content change")
	}
	if e.Enforce("alice", nil, "default", "pods", "get") {
		t.Error("expected alice no longer allowed after policy replaced")
	}
	if !e.Enforce("bob", nil, "default", "pods", "get") {
		t.Error("expected bob allowed after policy replaced")
	}
}

func TestReloadSkipsUnchangedMalformedFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "policy.yaml")
	if err := os.WriteFile(path, []byte(userPodsGetYAML("alice")), 0o600); err != nil {
		t.Fatal(err)
	}
	e := mustEnforcer(t, "defaultRoles: []")
	fr := &fileReloader{path: path, enforcer: e}

	if changed, err := fr.reloadIfChanged(); err != nil || !changed {
		t.Fatalf("first reload: changed=%v err=%v", changed, err)
	}

	if err := os.WriteFile(path, []byte("users:\n  alice: [no-such-role]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	changed, err := fr.reloadIfChanged()
	if err == nil {
		t.Fatal("expected a parse error on the malformed file")
	}
	if changed {
		t.Error("a malformed file must not report a successful reload")
	}
	if !e.Enforce("alice", nil, "default", "pods", "get") {
		t.Error("the last-good policy should remain active after a parse error")
	}

	// Repeating the error on every poll would flood the log.
	if changed, err := fr.reloadIfChanged(); changed || err != nil {
		t.Errorf("unchanged malformed file should be skipped, got changed=%v err=%v", changed, err)
	}

	if err := os.WriteFile(path, []byte(userPodsGetYAML("bob")), 0o600); err != nil {
		t.Fatal(err)
	}
	changed, err = fr.reloadIfChanged()
	if err != nil || !changed {
		t.Fatalf("reload after fix: changed=%v err=%v", changed, err)
	}
	if !e.Enforce("bob", nil, "default", "pods", "get") {
		t.Error("expected bob allowed after the fixed policy loaded")
	}
}

func TestWatchFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "policy.yaml")
	if err := os.WriteFile(path, []byte(aliceAdminYAML), 0o600); err != nil {
		t.Fatal(err)
	}
	e := mustEnforcer(t, "defaultRoles: []")
	ctx, cancel := context.WithCancel(context.Background())

	reloads := make(chan error, 4)
	done := make(chan struct{})
	go func() {
		WatchFile(ctx, e, path, 5*time.Millisecond, func(err error) { reloads <- err })
		close(done)
	}()

	waitReload := func(what string) {
		t.Helper()
		select {
		case err := <-reloads:
			if err != nil {
				t.Fatalf("%s: reload error %v", what, err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s: WatchFile never fired onReload", what)
		}
	}

	waitReload("initial load")
	if !e.Enforce("alice", nil, "any", "secrets", "delete") {
		t.Error("expected alice admin after the watcher loaded the file")
	}

	if err := os.WriteFile(path, []byte("users:\n  bob: [admin]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	waitReload("after edit")
	if e.Enforce("alice", nil, "any", "secrets", "delete") {
		t.Error("expected alice's admin revoked after the policy file changed")
	}

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("WatchFile did not return after context cancel")
	}
}

// Replacing a policy cancels every open stream.
func TestWatchFileKeepsUnchangedPolicy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "policy.yaml")
	if err := os.WriteFile(path, []byte(aliceAdminYAML), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := LoadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	synctest.Test(t, func(t *testing.T) {
		e := NewEnforcer(p)
		open := e.Lifetime()
		go WatchFile(t.Context(), e, path, 10*time.Second, nil)
		time.Sleep(time.Minute)
		if open.Err() != nil {
			t.Error("an unchanged policy file ended the open streams")
		}
	})
}
