package registry_test

import (
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/rest"

	"github.com/motoki317/kd/internal/kube/registry"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// A cold start lists every kind at once, so any client-side queue delays the first full graph.
func TestClientsDoNotThrottleInitialLists(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		clients, err := registry.ClientsForConfig(&rest.Config{
			Host: "https://example.invalid",
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": {"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"apiVersion":"v1","kind":"PodList","items":[]}`)),
					Request:    r,
				}, nil
			}),
		})
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		for range 150 {
			if _, err := clients.Dynamic.Resource(schema.GroupVersionResource{Version: "v1", Resource: "pods"}).List(t.Context(), metav1.ListOptions{}); err != nil {
				t.Fatal(err)
			}
		}
		if waited := time.Since(start); waited != 0 {
			t.Errorf("150 lists waited %v in the client, want none", waited)
		}
	})
}
