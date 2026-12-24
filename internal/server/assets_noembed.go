//go:build !embed_web

package server

import "io/fs"

// The package must also compile without a client build, for tests and CI.
func clientAssets() (fs.FS, bool) { return nil, false }
