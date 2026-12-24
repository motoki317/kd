// Package clilog prints kd's startup banner and logs: styled on a terminal, structured for log collectors.
package clilog

import (
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/term"
)

const (
	ansiReset  = "\x1b[0m"
	ansiDim    = "\x1b[2m"
	ansiBold   = "\x1b[1m"
	ansiRed    = "\x1b[31m"
	ansiGreen  = "\x1b[32m"
	ansiYellow = "\x1b[33m"
	ansiCyan   = "\x1b[36m"
	ansiGray   = "\x1b[90m"
)

type Format int

const (
	// FormatAuto is the console format on a terminal, else text.
	FormatAuto Format = iota
	FormatConsole
	FormatText
	FormatJSON
)

func ParseFormat(s string) (Format, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "auto":
		return FormatAuto, nil
	case "console", "pretty":
		return FormatConsole, nil
	case "text":
		return FormatText, nil
	case "json":
		return FormatJSON, nil
	}
	return FormatAuto, fmt.Errorf("clilog: invalid log format %q (want auto, console, text, or json)", s)
}

func ParseLevel(s string) (slog.Level, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "info":
		return slog.LevelInfo, nil
	case "debug":
		return slog.LevelDebug, nil
	case "warn", "warning":
		return slog.LevelWarn, nil
	case "error":
		return slog.LevelError, nil
	}
	return slog.LevelInfo, fmt.Errorf("clilog: invalid log level %q (want debug, info, warn, or error)", s)
}

type Console struct {
	w      io.Writer
	pretty bool
	color  bool
}

// Setup installs the default slog logger. fd is the descriptor behind w, for terminal detection; pass an
// invalid one such as ^uintptr(0) when there is none.
func Setup(w io.Writer, fd uintptr, level slog.Level, format Format) *Console {
	pretty := format == FormatConsole || (format == FormatAuto && term.IsTerminal(int(fd)))
	color := pretty && colorEnabled()

	opts := &slog.HandlerOptions{Level: level}
	var h slog.Handler
	switch {
	case format == FormatJSON:
		h = slog.NewJSONHandler(w, opts)
	case format == FormatText:
		h = slog.NewTextHandler(w, opts)
	case pretty:
		h = &consoleHandler{mu: &sync.Mutex{}, w: w, level: level, color: color}
	default: // FormatAuto without a terminal
		h = slog.NewTextHandler(w, opts)
	}
	slog.SetDefault(slog.New(h))
	return &Console{w: w, pretty: pretty, color: color}
}

// See https://no-color.org/.
func colorEnabled() bool {
	if _, ok := os.LookupEnv("NO_COLOR"); ok {
		return false
	}
	return os.Getenv("TERM") != "dumb"
}

// Ready announces the URLs. addr is the resolved listen address, such as "[::]:9123".
func (c *Console) Ready(addr string, took time.Duration) {
	local, network := resolveURLs(addr, lanIPs())
	if !c.pretty {
		slog.Info("dashboard ready", "url", local, "addr", addr, "took", took.Round(time.Millisecond))
		return
	}
	var b strings.Builder
	b.WriteString("\n  ")
	b.WriteString(c.style(ansiBold, "kd"))
	b.WriteString(c.style(ansiDim, " ready in "+fmtDuration(took)))
	b.WriteString("\n\n")
	b.WriteString(c.urlLine("Local", local))
	for _, n := range network {
		b.WriteString(c.urlLine("Network", n))
	}
	b.WriteByte('\n')
	_, _ = io.WriteString(c.w, b.String())
}

func (c *Console) urlLine(label, url string) string {
	arrow := c.style(ansiGreen, "➜")
	// Pad before styling, because escape codes would count toward the width.
	padded := fmt.Sprintf("%-9s", label+":")
	return "  " + arrow + "  " + c.style(ansiBold, padded) + c.style(ansiCyan, url) + "\n"
}

func (c *Console) style(code, s string) string {
	if !c.color {
		return s
	}
	return code + s + ansiReset
}

func resolveURLs(addr string, lan []string) (local string, network []string) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "http://" + addr + "/", nil
	}
	switch host {
	case "", "0.0.0.0", "::":
		local = makeURL("localhost", port)
		for _, ip := range lan {
			network = append(network, makeURL(ip, port))
		}
	default:
		local = makeURL(host, port)
	}
	return local, network
}

func makeURL(host, port string) string {
	return "http://" + net.JoinHostPort(host, port) + "/"
}

// IPv6 is skipped because its link-local addresses are noise in the banner.
func lanIPs() []string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	var out []string
	for _, a := range addrs {
		var ip net.IP
		switch v := a.(type) {
		case *net.IPNet:
			ip = v.IP
		case *net.IPAddr:
			ip = v.IP
		}
		if ip == nil || ip.IsLoopback() {
			continue
		}
		if ip4 := ip.To4(); ip4 != nil {
			out = append(out, ip4.String())
		}
	}
	return out
}

func fmtDuration(d time.Duration) string {
	if d < time.Second {
		return strconv.FormatInt(d.Milliseconds(), 10) + "ms"
	}
	return strconv.FormatFloat(d.Seconds(), 'f', 1, 64) + "s"
}
