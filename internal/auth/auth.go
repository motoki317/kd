// Package auth reads the caller's identity from a header that a forward-auth proxy sets; kd itself
// authenticates nobody. See docs/ADR/20260527-proxy-authentication.md.
package auth

import (
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

type Identity struct {
	User   string
	Groups []string
}

type Config struct {
	UserHeader      string
	GroupsHeader    string
	GroupsDelimiter string
	// TrustedProxies lists the peers that may assert identity headers. Empty trusts every peer.
	TrustedProxies []netip.Prefix
	// DevUser bypasses the header and proxy checks.
	DevUser string
}

var (
	ErrNoIdentity     = errors.New("auth: no identity header")
	ErrUntrustedProxy = errors.New("auth: request from untrusted proxy")
)

func (c Config) Identify(r *http.Request) (Identity, error) {
	if c.DevUser != "" {
		return Identity{User: c.DevUser}, nil
	}

	if len(c.TrustedProxies) > 0 && !c.peerTrusted(r) {
		return Identity{}, ErrUntrustedProxy
	}

	user := strings.TrimSpace(r.Header.Get(c.UserHeader))
	if user == "" {
		return Identity{}, ErrNoIdentity
	}

	return Identity{User: user, Groups: c.groups(r)}, nil
}

func (c Config) groups(r *http.Request) []string {
	if c.GroupsHeader == "" {
		return nil
	}
	delim := c.GroupsDelimiter
	if delim == "" {
		delim = ","
	}
	var groups []string
	for _, g := range strings.Split(r.Header.Get(c.GroupsHeader), delim) {
		if g = strings.TrimSpace(g); g != "" {
			groups = append(groups, g)
		}
	}
	return groups
}

func (c Config) peerTrusted(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	for _, p := range c.TrustedProxies {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}
