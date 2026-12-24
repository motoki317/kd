// Command kd is a web-served Kubernetes dashboard.
//
// It connects to a Kubernetes cluster via client-go informers, builds a relationship
// graph of cluster resources, and serves an ArgoCD-style 2D topology UI over HTTP.
// See docs/ADR/ for the design decisions behind this tool.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	_ "net/http/pprof" // registers /debug/pprof/* on http.DefaultServeMux; only served when --pprof-addr is set
	"os"
	"os/signal"
	"runtime/debug"
	"syscall"
	"time"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/motoki317/kd/internal/api"
	"github.com/motoki317/kd/internal/auth"
	"github.com/motoki317/kd/internal/clilog"
	"github.com/motoki317/kd/internal/config"
	"github.com/motoki317/kd/internal/kube/kubeconfig"
	"github.com/motoki317/kd/internal/kube/registry"
	"github.com/motoki317/kd/internal/kube/store"
	"github.com/motoki317/kd/internal/rbac"
	"github.com/motoki317/kd/internal/server"
	"github.com/motoki317/kd/internal/version"
)

func main() {
	if err := run(); err != nil {
		slog.Error("kd exited with error", "err", err)
		os.Exit(1)
	}
}

func run() error {
	// The informer cache is long-lived: a smaller GC target saved about 12% peak RSS on a medium cluster.
	// Respect GOGC when the operator has chosen a different CPU/memory trade-off.
	if _, ok := os.LookupEnv("GOGC"); !ok {
		debug.SetGCPercent(50)
	}

	cfg, err := config.Load(os.Args[1:])
	if errors.Is(err, flag.ErrHelp) {
		// -h is a requested exit, not a failure — flag already printed the usage; an ERROR log
		// here would make a new operator's first command look like a crash.
		os.Exit(2)
	}
	if err != nil {
		return err
	}

	if cfg.Version {
		info := version.Get()
		fmt.Printf("kd %s\ncommit %s\n", info.Version, info.Commit)
		return nil
	}

	started := time.Now()
	console := clilog.Setup(os.Stderr, os.Stderr.Fd(), cfg.LogLevel, cfg.LogFormat)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	context.AfterFunc(ctx, stop) // a second signal ends the process without waiting for responses

	if cfg.PprofAddr != "" {
		// Separate listener bound to the default mux (where net/http/pprof registers in init),
		// so the profiler is never reachable from the authenticated UI port.
		go func() {
			slog.Warn("pprof listener enabled", "addr", cfg.PprofAddr)
			pprofSrv := &http.Server{Addr: cfg.PprofAddr, Handler: http.DefaultServeMux, ReadHeaderTimeout: 10 * time.Second}
			if err := pprofSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				slog.Error("pprof listener failed", "err", err)
			}
		}()
	}

	reg, inCluster, err := newRegistry(cfg.Kubeconfig, store.Options{
		Resync:     cfg.Resync,
		SkipKinds:  cfg.SkipKinds,
		EagerKinds: cfg.EagerKinds,
	})
	if err != nil {
		return err
	}

	policy, err := rbac.LoadFile(cfg.PolicyPath)
	if err != nil {
		return err
	}
	enforcer := rbac.NewEnforcer(policy)
	if cfg.PolicyPath != "" {
		go rbac.WatchFile(ctx, enforcer, cfg.PolicyPath, cfg.PolicyReloadInterval, func(err error) {
			if err != nil {
				slog.Error("policy reload failed", "err", err)
				return
			}
			slog.Info("policy reloaded", "path", cfg.PolicyPath)
		})
	}

	devUser := cfg.EffectiveDevUser(inCluster)
	authCfg := auth.Config{
		UserHeader:      cfg.UserHeader,
		GroupsHeader:    cfg.GroupsHeader,
		GroupsDelimiter: cfg.GroupsDelimiter,
		TrustedProxies:  cfg.TrustedProxies,
		DevUser:         devUser,
	}
	apiServer := api.New(api.FromRegistry(reg), enforcer)
	handler := server.New(authCfg, apiServer.Routes())

	srv := &http.Server{
		Handler: handler,
		// No WriteTimeout: SSE streams are long-lived. ReadHeaderTimeout guards slow-header DoS.
		ReadHeaderTimeout: 10 * time.Second,
	}
	srv.RegisterOnShutdown(apiServer.CloseStreams)

	// Bind before announcing so the banner's URLs are reachable the instant they're printed (and
	// so a port conflict fails loudly here rather than after a misleading "ready").
	ln, err := net.Listen("tcp", cfg.ListenAddr(devUser))
	if err != nil {
		return err
	}

	if devUser != "" {
		slog.Info("running in local mode, authentication disabled", "user", devUser)
	}
	console.Ready(ln.Addr().String(), time.Since(started))

	// Discovery can stall on a slow API server. The first request shares this background build.
	slog.Info("connecting to cluster", "context", reg.Default())
	go func() {
		connStart := time.Now()
		if err := reg.Prewarm(ctx, reg.Default()); err != nil {
			if !errors.Is(err, context.Canceled) {
				slog.Error("cluster connection failed", "context", reg.Default(), "err", err)
			}
			return
		}
		slog.Info("cluster connected", "context", reg.Default(), "took", time.Since(connStart).Round(time.Millisecond))
	}()

	return serve(ctx, srv, ln)
}

func serve(ctx context.Context, srv *http.Server, ln net.Listener) error {
	served := make(chan error, 1)
	go func() { served <- srv.Serve(ln) }()
	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}
	// Serve returns as soon as Shutdown starts, but in-flight responses last until Shutdown returns.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		slog.Warn("stopped before every response finished", "err", err)
	}
	return nil
}

// newRegistry chooses between in-cluster mode (single hidden context) and kubeconfig mode
// (UI-selectable contexts). In-cluster is preferred only when neither --kubeconfig nor
// KUBECONFIG was given AND rest.InClusterConfig() succeeds — matching the prior single-client behavior. The
// returned bool reports which branch was taken; callers use it to gate auto dev mode (off
// in-cluster, candidate when local).
func newRegistry(kubeconfigPath string, storeOpts store.Options) (*registry.Registry, bool, error) {
	if kubeconfigPath == "" && os.Getenv(clientcmd.RecommendedConfigPathEnvVar) == "" {
		if cfg, err := rest.InClusterConfig(); err == nil {
			clients, err := registry.ClientsForConfig(cfg)
			if err != nil {
				return nil, false, err
			}
			return registry.NewInCluster(clients, storeOpts), true, nil
		}
	}
	loader, err := kubeconfig.Load(kubeconfigPath)
	if err != nil {
		return nil, false, err
	}
	return registry.NewKubeconfig(loader, storeOpts), false, nil
}
