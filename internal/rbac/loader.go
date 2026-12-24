package rbac

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"time"
)

// LoadFile returns the built-in default policy when path is empty.
func LoadFile(path string) (*Policy, error) {
	if path == "" {
		return Parse(nil)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("rbac: read policy file: %w", err)
	}
	return Parse(data)
}

type fileReloader struct {
	path     string
	enforcer *Enforcer
	lastSum  [sha256.Size]byte // of the last attempt, even a malformed one
}

// lastSum advances even when parsing fails, so that a malformed file is reported once, not on every poll.
func (fr *fileReloader) reloadIfChanged() (bool, error) {
	data, err := os.ReadFile(fr.path)
	if err != nil {
		return false, fmt.Errorf("rbac: read policy file: %w", err)
	}
	sum := sha256.Sum256(data)
	if sum == fr.lastSum {
		return false, nil
	}
	fr.lastSum = sum
	policy, err := Parse(data)
	if err != nil {
		return false, fmt.Errorf("rbac: parse policy file: %w", err)
	}
	fr.enforcer.Replace(policy)
	return true, nil
}

// WatchFile calls onReload, unless nil, after each reload and each failure.
func WatchFile(ctx context.Context, e *Enforcer, path string, interval time.Duration, onReload func(error)) {
	fr := &fileReloader{path: path, enforcer: e, lastSum: e.current().sum}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if changed, err := fr.reloadIfChanged(); (changed || err != nil) && onReload != nil {
				onReload(err)
			}
		}
	}
}
