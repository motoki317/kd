package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"testing"
	"time"
)

func TestServeFinishesInFlightResponses(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cancel()
		time.Sleep(200 * time.Millisecond)
		_, _ = io.WriteString(w, "manifest")
	})}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	responded := make(chan string, 1)
	go func() {
		resp, err := http.Get("http://" + ln.Addr().String())
		if err != nil {
			responded <- err.Error()
			return
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		responded <- string(body)
	}()
	if err := serve(ctx, srv, ln); err != nil {
		t.Fatalf("serve: %v", err)
	}
	// The process exits once serve returns, so the response must be complete by now.
	select {
	case got := <-responded:
		if got != "manifest" {
			t.Errorf("response = %q, want manifest", got)
		}
	case <-time.After(50 * time.Millisecond):
		t.Error("serve returned before the in-flight response finished")
	}
}
