package graph

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestNodeLoggableWireContract(t *testing.T) {
	typ := reflect.TypeOf(Node{})
	field, ok := typ.FieldByName("Loggable")
	if !ok {
		t.Fatal("Node must expose Loggable")
	}
	if got := field.Tag.Get("json"); got != "loggable,omitempty" {
		t.Fatalf("Node.Loggable json tag = %q, want loggable,omitempty", got)
	}

	node := reflect.New(typ).Elem()
	node.FieldByName("Loggable").SetBool(true)
	data, err := json.Marshal(node.Interface())
	if err != nil {
		t.Fatal(err)
	}
	if got := string(data); !strings.Contains(got, `"loggable":true`) {
		t.Fatalf("true Loggable must marshal on the wire, got %s", got)
	}
}

func TestDiff(t *testing.T) {
	prev := &Graph{
		Nodes: []Node{
			{ID: "a", Kind: "Pod", Name: "a", Health: HealthHealthy},
			{ID: "b", Kind: "Pod", Name: "b", Health: HealthHealthy},
		},
		Edges: []Edge{
			{From: "a", To: "b", Type: EdgeOwner},
		},
	}
	next := &Graph{
		Nodes: []Node{
			{ID: "a", Kind: "Pod", Name: "a", Health: HealthDegraded}, // changed health
			{ID: "c", Kind: "Pod", Name: "c", Health: HealthHealthy},  // added; b removed
		},
		Edges: []Edge{
			{From: "a", To: "c", Type: EdgeOwner}, // added; a->b removed
		},
	}

	p := Diff(prev, next)

	upsertIDs := func() []string {
		var ids []string
		for _, n := range p.UpsertNodes {
			ids = append(ids, n.ID)
		}
		slices.Sort(ids)
		return ids
	}()
	if want := []string{"a", "c"}; !slices.Equal(upsertIDs, want) {
		t.Errorf("upsert node ids = %v, want %v (a changed, c added)", upsertIDs, want)
	}
	if !slices.Equal(p.RemoveNodeIDs, []string{"b"}) {
		t.Errorf("remove node ids = %v, want [b]", p.RemoveNodeIDs)
	}
	if len(p.UpsertEdges) != 1 || p.UpsertEdges[0].To != "c" {
		t.Errorf("upsert edges = %v, want [a->c]", p.UpsertEdges)
	}
	if len(p.RemoveEdges) != 1 || p.RemoveEdges[0].To != "b" {
		t.Errorf("remove edges = %v, want [a->b]", p.RemoveEdges)
	}
}

// A rebuild allocates new pointers, slices, and maps, so Diff must compare a node by value and still
// report a change behind a pointer.
func TestDiffComparesNodesByValue(t *testing.T) {
	node := func(cpu int64) Node {
		return Node{ID: "a", Labels: map[string]string{"app": "x"}, Images: []string{"img:1"},
			Endpoints: &Endpoints{Ready: 1, Total: 2}, Requests: &Resources{CPUMilli: &cpu}}
	}
	prev := &Graph{Nodes: []Node{node(2000)}}
	if p := Diff(prev, &Graph{Nodes: []Node{node(2000)}}); !p.Empty() {
		t.Errorf("diff of equal rebuilt nodes = %+v, want empty", p)
	}
	if p := Diff(prev, &Graph{Nodes: []Node{node(3000)}}); len(p.UpsertNodes) != 1 {
		t.Errorf("upserts after a request change = %+v, want the node", p.UpsertNodes)
	}
}
