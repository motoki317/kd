// Package version reports the build's version and commit. Release builds set both with -ldflags; otherwise
// they come from the VCS data that Go embeds.
package version

import (
	"runtime/debug"
	"sync"
)

// Set with -ldflags "-X ...".
var (
	version string
	commit  string
)

type Info struct {
	// Version is git describe output such as "v0.3.0-5-gabc1234", a short commit, or "dev".
	Version string `json:"version"`
	Commit  string `json:"commit"`
}

var (
	once   sync.Once
	cached Info
)

func Get() Info {
	once.Do(func() {
		rev, modified := vcsStamp()
		cached = resolve(version, commit, rev, modified)
	})
	return cached
}

func resolve(ldVersion, ldCommit, vcsRev string, vcsModified bool) Info {
	v, c := ldVersion, ldCommit
	if c == "" {
		c = vcsRev
	}
	if v == "" && vcsRev != "" {
		// Go embeds the revision but no tag.
		v = vcsRev
		if len(v) > 12 {
			v = v[:12]
		}
		if vcsModified {
			v += "-dirty"
		}
	}
	if v == "" {
		v = "dev"
	}
	if c == "" {
		c = "unknown"
	}
	return Info{Version: v, Commit: c}
}

func vcsStamp() (rev string, modified bool) {
	bi, ok := debug.ReadBuildInfo()
	if !ok {
		return "", false
	}
	for _, s := range bi.Settings {
		switch s.Key {
		case "vcs.revision":
			rev = s.Value
		case "vcs.modified":
			modified = s.Value == "true"
		}
	}
	return rev, modified
}
