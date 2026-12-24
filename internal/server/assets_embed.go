//go:build embed_web

package server

import (
	"embed"
	"io/fs"
)

// `just build-web` fills this directory.
//
//go:embed all:webdist
var webdist embed.FS

func clientAssets() (fs.FS, bool) {
	sub, err := fs.Sub(webdist, "webdist")
	if err != nil {
		return nil, false
	}
	return sub, true
}
