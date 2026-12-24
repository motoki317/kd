// Package server combines authentication, the API, and the embedded client into one HTTP handler.
package server

import (
	"encoding/json"
	"io/fs"
	"log/slog"
	"net/http"
	"runtime/debug"
	"strings"

	"github.com/motoki317/kd/internal/auth"
)

// Only /api/ requires authentication, so that kubelet probes can reach /healthz.
func New(authCfg auth.Config, apiHandler http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.Handle("/api/", authCfg.Middleware(apiHandler))
	mux.Handle("/", clientHandler())
	return recoverer(gzipMiddleware(mux))
}

func clientHandler() http.Handler {
	fsys, ok := clientAssets()
	if !ok {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(placeholderHTML))
		})
	}
	return spaHandler(fsys)
}

// Public files can look fingerprinted too; only Vite knows which URLs it generated.
func builtAssets(fsys fs.FS) map[string]bool {
	data, err := fs.ReadFile(fsys, "asset-manifest.json")
	if err != nil {
		return nil
	}
	var manifest map[string]struct {
		File        string
		CSS, Assets []string
	}
	if json.Unmarshal(data, &manifest) != nil {
		return nil
	}
	files := make(map[string]bool)
	for _, chunk := range manifest {
		files[chunk.File] = true
		for _, file := range append(chunk.CSS, chunk.Assets...) {
			files[file] = true
		}
	}
	return files
}

// Client-side routes need the SPA entry point, but missing bundles must not return HTML.
func spaHandler(fsys fs.FS) http.Handler {
	immutable := builtAssets(fsys)
	fileServer := http.FileServer(http.FS(fsys))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(r.URL.Path, "/")
		if p == "" {
			p = "index.html"
		}
		_, err := fs.Stat(fsys, p)
		if err != nil || p == "index.html" {
			w.Header().Set("Cache-Control", "no-cache")
		} else if immutable[p] {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		if err != nil {
			if strings.HasPrefix(p, "assets/") {
				http.NotFound(w, r)
				return
			}
			http.ServeFileFS(w, r, fsys, "index.html")
			return
		}
		fileServer.ServeHTTP(w, r)
	})
}

// Without recoverer, net/http would close the connection without a response.
func recoverer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				slog.Error("panic serving request", "path", r.URL.Path, "recover", rec, "stack", string(debug.Stack()))
				http.Error(w, "internal server error", http.StatusInternalServerError)
			}
		}()
		next.ServeHTTP(w, r)
	})
}

const placeholderHTML = `<!doctype html><html><head><meta charset="utf-8"><title>kd</title></head>
<body style="font-family:system-ui;max-width:40rem;margin:4rem auto;line-height:1.6">
<h1>kd</h1>
<p>The API is running. The web client was not embedded in this build.</p>
<p>Run <code>just dev</code> for local development, or <code>just build</code> to embed the client.</p>
</body></html>`
