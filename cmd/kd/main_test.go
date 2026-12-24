package main

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/motoki317/kd/internal/config"
	"github.com/motoki317/kd/internal/kube/store"
)

func TestKubeconfigEnvMergesFileList(t *testing.T) {
	dir := t.TempDir()
	var list []string
	for _, name := range []string{"team-a", "team-b"} {
		path := filepath.Join(dir, name)
		body := fmt.Sprintf(`apiVersion: v1
kind: Config
current-context: %[1]s
clusters: [{name: %[1]s, cluster: {server: "https://%[1]s.example.com"}}]
contexts: [{name: %[1]s, context: {cluster: %[1]s}}]
`, name)
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		list = append(list, path)
	}
	t.Setenv("KUBECONFIG", list[0]+string(filepath.ListSeparator)+list[1])

	cfg, err := config.Load(nil)
	if err != nil {
		t.Fatal(err)
	}
	reg, _, err := newRegistry(cfg.Kubeconfig, store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if got := reg.List(); len(got) != 2 || got[0].Name != "team-a" || got[1].Name != "team-b" {
		t.Errorf("contexts = %+v, want both files' contexts", got)
	}
	if reg.Default() != "team-a" {
		t.Errorf("default = %q, want the first file's current-context", reg.Default())
	}
}
