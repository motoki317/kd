package graph

import (
	"strings"
	"testing"
)

func TestServiceEndpointReadiness(t *testing.T) {
	const fixture = `
apiVersion: v1
kind: Pod
metadata:
  name: web-ready
  namespace: shop
  uid: p1
  labels:
    app: web
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: web-starting
  namespace: shop
  uid: p2
  labels:
    app: web
status:
  phase: Running
  conditions:
    - type: Ready
      status: "False"
---
apiVersion: v1
kind: Pod
metadata:
  name: web-no-conditions
  namespace: shop
  uid: p5
  labels:
    app: web
status:
  phase: Running
---
apiVersion: v1
kind: Pod
metadata:
  name: other
  namespace: shop
  uid: p3
  labels:
    app: db
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: down
  namespace: shop
  uid: p4
  labels:
    app: down
status:
  phase: Running
  conditions:
    - type: Ready
      status: "False"
---
apiVersion: v1
kind: Pod
metadata:
  name: web-evicted
  namespace: shop
  uid: p7
  labels:
    app: web
status:
  phase: Failed
  reason: Evicted
---
apiVersion: v1
kind: Pod
metadata:
  name: finished
  namespace: shop
  uid: p6
  labels:
    app: finished
status:
  phase: Succeeded
---
apiVersion: v1
kind: Service
metadata:
  name: finished-svc
  namespace: shop
  uid: svc6
spec:
  selector:
    app: finished
---
apiVersion: v1
kind: Service
metadata:
  name: web-svc
  namespace: shop
  uid: svc1
spec:
  selector:
    app: web
---
apiVersion: v1
kind: Service
metadata:
  name: down-svc
  namespace: shop
  uid: svc4
spec:
  selector:
    app: down
---
apiVersion: v1
kind: Service
metadata:
  name: managed-svc
  namespace: shop
  uid: svc2
spec: {}
---
apiVersion: v1
kind: Service
metadata:
  name: orphan-svc
  namespace: shop
  uid: svc3
spec:
  selector:
    app: ghost
---
apiVersion: v1
kind: Service
metadata:
  name: alias-svc
  namespace: shop
  uid: svc5
spec:
  type: ExternalName
  externalName: db.example.com
  selector:
    app: web
`
	g := Build(decodeFixture(t, fixture))

	// The evicted pod does not count, and a pod with no conditions yet is not ready.
	web := nodeByName(g, "Service", "web-svc")
	if web.Endpoints == nil || web.Endpoints.Ready != 1 || web.Endpoints.Total != 3 {
		t.Errorf("web-svc endpoints = %+v, want 1/3", web.Endpoints)
	}
	if web.Health != HealthHealthy {
		t.Errorf("web-svc health = %q, want Healthy (still has a ready backend)", web.Health)
	}

	if ep := nodeByName(g, "Service", "managed-svc").Endpoints; ep != nil {
		t.Errorf("selectorless service should have no endpoints, got %+v", ep)
	}

	orphan := nodeByName(g, "Service", "orphan-svc")
	if orphan.Endpoints == nil || orphan.Endpoints.Total != 0 {
		t.Errorf("orphan-svc endpoints = %+v, want 0/0", orphan.Endpoints)
	}
	if orphan.Health != HealthDegraded || orphan.Status != "no endpoints" {
		t.Errorf("orphan-svc = %q/%q, want Degraded/\"no endpoints\"", orphan.Health, orphan.Status)
	}

	finished := nodeByName(g, "Service", "finished-svc")
	if finished.Health != HealthDegraded || finished.Status != "no endpoints" {
		t.Errorf("finished-svc = %q/%q, want Degraded/\"no endpoints\"", finished.Health, finished.Status)
	}

	down := nodeByName(g, "Service", "down-svc")
	if down.Health != HealthDegraded || down.Status != "0/1 ready" {
		t.Errorf("down-svc = %q/%q, want Degraded/\"0/1 ready\"", down.Health, down.Status)
	}

	// The selector of alias-svc matches pods, but Kubernetes ignores it.
	alias := nodeByName(g, "Service", "alias-svc")
	if alias.Endpoints != nil {
		t.Errorf("ExternalName service should have no endpoints, got %+v", alias.Endpoints)
	}
	if alias.Health != HealthHealthy {
		t.Errorf("alias-svc health = %q, want Healthy (selector is inert on ExternalName)", alias.Health)
	}
}

func TestServiceNamedTargetPortMismatch(t *testing.T) {
	const fixture = `
apiVersion: v1
kind: Pod
metadata:
  name: web-1
  namespace: shop
  uid: p1
  labels:
    app: web
spec:
  containers:
    - name: main
      image: nginx
      ports:
        - name: web
          containerPort: 80
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Service
metadata:
  name: typo-svc
  namespace: shop
  uid: svc1
spec:
  selector:
    app: web
  ports:
    - port: 80
      targetPort: http
---
apiVersion: v1
kind: Service
metadata:
  name: named-ok-svc
  namespace: shop
  uid: svc2
spec:
  selector:
    app: web
  ports:
    - port: 80
      targetPort: web
---
apiVersion: v1
kind: Service
metadata:
  name: numeric-svc
  namespace: shop
  uid: svc3
spec:
  selector:
    app: web
  ports:
    - port: 80
      targetPort: 80
`
	g := Build(decodeFixture(t, fixture))

	typo := nodeByName(g, "Service", "typo-svc")
	if typo.Endpoints == nil || typo.Endpoints.Ready != 0 || typo.Endpoints.Total != 1 {
		t.Errorf("typo-svc endpoints = %+v, want 0/1", typo.Endpoints)
	}
	if typo.Health != HealthDegraded || typo.Status != "0/1 ready" {
		t.Errorf("typo-svc = %q/%q, want Degraded/\"0/1 ready\"", typo.Health, typo.Status)
	}
	if typo.Message == "" || !strings.Contains(typo.Message, `targetPort "http"`) {
		t.Errorf("typo-svc message = %q, want the unresolved-port explanation", typo.Message)
	}

	for _, name := range []string{"named-ok-svc", "numeric-svc"} {
		svc := nodeByName(g, "Service", name)
		if svc.Endpoints == nil || svc.Endpoints.Ready != 1 || svc.Endpoints.Total != 1 {
			t.Errorf("%s endpoints = %+v, want 1/1", name, svc.Endpoints)
		}
		if svc.Health != HealthHealthy || svc.Message != "" {
			t.Errorf("%s = %q (msg %q), want Healthy with no message", name, svc.Health, svc.Message)
		}
	}
}

func TestSummarizeCountsEndpointlessService(t *testing.T) {
	const fixture = `
apiVersion: v1
kind: Service
metadata:
  name: orphan-svc
  namespace: shop
  uid: svc1
spec:
  selector:
    app: ghost
`
	if got := Summarize(decodeFixture(t, fixture)); got.Health != HealthDegraded || got.NonReady != 1 {
		t.Errorf("Summarize = %+v, want Degraded/1", got)
	}
}
