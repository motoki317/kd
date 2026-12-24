package discovery

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/rest/fake"
)

// FakeDiscovery does not supply preferred resources.
type stubDiscovery struct {
	discovery.ServerResourcesInterfaceWithContext
	resources []*metav1.APIResourceList
	err       error
}

func (s *stubDiscovery) ServerPreferredResourcesWithContext(context.Context) ([]*metav1.APIResourceList, error) {
	return s.resources, s.err
}

func TestFromClientFiltersAndSorts(t *testing.T) {
	stub := &stubDiscovery{resources: []*metav1.APIResourceList{
		{
			GroupVersion: "v1",
			APIResources: []metav1.APIResource{
				{Name: "pods", Kind: "Pod", Namespaced: true, ShortNames: []string{"po"}, Verbs: metav1.Verbs{"get", "list", "watch"}},
				{Name: "pods/log", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}},
				{Name: "nodes", Kind: "Node", Namespaced: false, Verbs: metav1.Verbs{"get", "list", "watch"}},
				{Name: "componentstatuses", Kind: "ComponentStatus", Namespaced: false, Verbs: metav1.Verbs{"get", "list"}},
			},
		},
		{
			GroupVersion: "argoproj.io/v1alpha1",
			APIResources: []metav1.APIResource{
				{Name: "workflows", Kind: "Workflow", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch"}},
			},
		},
	}}

	got, err := FromClient(stub).Discover(context.Background())
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}

	want := []Resource{
		{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "nodes"}, Kind: "Node", Namespaced: false},
		{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "pods"}, Kind: "Pod", Namespaced: true, ShortNames: []string{"po"}},
		{GVR: schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "workflows"}, Kind: "Workflow", Namespaced: true},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Discover() filtered/sorted result mismatch\n got: %#v\nwant: %#v", got, want)
	}
}

func TestDiscoverKeepsPartialResults(t *testing.T) {
	stub := &stubDiscovery{
		resources: []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Verbs: metav1.Verbs{"list", "watch"}}}}},
		err: &discovery.ErrGroupDiscoveryFailed{Groups: map[schema.GroupVersion]error{
			{Group: "broken.example", Version: "v1"}: errors.New("unavailable"),
		}},
	}
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	defer slog.SetDefault(previous)

	got, err := FromClient(stub).Discover(t.Context())
	if err != nil || len(got) != 1 || got[0].GVR.Resource != "pods" {
		t.Fatalf("Discover() = %v, %v; want pods despite group failure", got, err)
	}
	if !strings.Contains(logs.String(), "broken.example") {
		t.Errorf("logs = %q, want the missing group", logs.String())
	}
}

// isSubresource keys solely on a "/" in the resource name — "pods/status", "deployments/scale" are
// subresources kd must not list/watch as top-level objects; a bare name is a real resource.
func TestIsSubresource(t *testing.T) {
	cases := map[string]bool{
		"pods":              false,
		"deployments":       false,
		"pods/status":       true,
		"pods/log":          true,
		"deployments/scale": true,
	}
	for name, want := range cases {
		if got := isSubresource(metav1.APIResource{Name: name}); got != want {
			t.Errorf("isSubresource(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestDiscoverCancelsInFlightRequest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		httpClient := fake.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
			switch req.URL.Path {
			case "/api":
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"versions":["v1"]}`))}, nil
			case "/apis":
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"groups":[]}`))}, nil
			case "/api/v1":
			default:
				return nil, errors.New("unexpected discovery request: " + req.URL.Path)
			}
			cancel()
			select {
			case <-req.Context().Done():
				return nil, req.Context().Err()
			case <-time.After(time.Second):
				t.Error("in-flight discovery request ignored cancellation")
				return nil, errors.New("request timed out")
			}
		})
		client, err := discovery.NewDiscoveryClientForConfigAndClient(&rest.Config{}, httpClient)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := FromClient(client).Discover(ctx); !errors.Is(err, context.Canceled) {
			t.Fatalf("Discover() error = %v, want context.Canceled", err)
		}
	})
}
