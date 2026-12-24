package graph

import (
	"fmt"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

func dsNodeSelector(obj runtime.Object) string {
	d, ok := obj.(*appsv1.DaemonSet)
	if !ok {
		return ""
	}
	return labelMapString(d.Spec.Template.Spec.NodeSelector)
}

func batchActive(obj runtime.Object) int32 {
	switch o := obj.(type) {
	case *batchv1.Job:
		return o.Status.Active
	case *batchv1.CronJob:
		return int32(len(o.Status.Active))
	}
	return 0
}

func batchFailed(obj runtime.Object) int32 {
	if o, ok := obj.(*batchv1.Job); ok {
		return o.Status.Failed
	}
	return 0
}

func cronLastRun(obj runtime.Object) string {
	if o, ok := obj.(*batchv1.CronJob); ok && o.Status.LastScheduleTime != nil {
		return o.Status.LastScheduleTime.UTC().Format(time.RFC3339)
	}
	if u := asUnstructuredKind(obj, "CronWorkflow"); u != nil {
		if t, ok, _ := unstructured.NestedString(u.Object, "status", "lastScheduledTime"); ok {
			return t
		}
	}
	return ""
}

// Argo Workflows 3.6 added the list spec.schedules. Before that, only spec.schedule exists.
func cronWorkflowSchedule(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "CronWorkflow")
	if u == nil {
		return ""
	}
	var crons []string
	if list, ok, _ := unstructured.NestedStringSlice(u.Object, "spec", "schedules"); ok {
		crons = list
	} else if one, ok, _ := unstructured.NestedString(u.Object, "spec", "schedule"); ok && one != "" {
		crons = []string{one}
	}
	if len(crons) == 0 {
		return ""
	}
	sched := strings.Join(crons, ", ")
	if tz, ok, _ := unstructured.NestedString(u.Object, "spec", "timezone"); ok && tz != "" {
		sched += " (" + tz + ")"
	}
	return sched
}

func hpaScale(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "HorizontalPodAutoscaler")
	if u == nil {
		return ""
	}
	cur, hasCur := nestedNum(u.Object, "status", "currentReplicas")
	des, hasDes := nestedNum(u.Object, "status", "desiredReplicas")
	if !hasCur && !hasDes {
		return "" // status not filled yet
	}
	// A desired count of 0 usually means that the HPA could not compute one, not a scale-down.
	if hasDes && des > 0 && des != cur {
		return fmt.Sprintf("%d → %d", cur, des)
	}
	// TooManyReplicas means that demand exceeds the maximum. TooFewReplicas, idling at the minimum, is
	// normal.
	if conds, found, _ := unstructured.NestedSlice(u.Object, "status", "conditions"); found {
		for _, c := range conds {
			if m, ok := c.(map[string]any); ok && m["type"] == "ScalingLimited" && m["status"] == "True" && m["reason"] == "TooManyReplicas" {
				return fmt.Sprintf("%d · at max", cur)
			}
		}
	}
	return fmt.Sprintf("%d", cur)
}

// minReplicas defaults to 1 in the API.
func hpaRange(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "HorizontalPodAutoscaler")
	if u == nil {
		return ""
	}
	maxR, hasMax := nestedNum(u.Object, "spec", "maxReplicas")
	if !hasMax {
		return ""
	}
	minR, hasMin := nestedNum(u.Object, "spec", "minReplicas")
	if !hasMin {
		minR = 1
	}
	return fmt.Sprintf("%d–%d", minR, maxR)
}

func hpaMetricSide(m map[string]any) string {
	if m == nil {
		return ""
	}
	if v, ok := nestedNum(m, "averageUtilization"); ok {
		return fmt.Sprintf("%d%%", v)
	}
	if s, ok := m["averageValue"].(string); ok {
		return s
	}
	return ""
}

func hpaResourceMetric(entry any) (name string, res map[string]any, ok bool) {
	mm, isMap := entry.(map[string]any)
	if !isMap || mm["type"] != "Resource" {
		return "", nil, false
	}
	res, _ = mm["resource"].(map[string]any)
	if res == nil {
		return "", nil, false
	}
	name, _ = res["name"].(string)
	return name, res, true
}

// hpaMetrics skips Pods, Object, and External metrics, and falls back to the autoscaling/v1 fields. "—"
// marks a target without a sample.
func hpaMetrics(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "HorizontalPodAutoscaler")
	if u == nil {
		return ""
	}
	currentByName := map[string]string{}
	current, _, _ := unstructured.NestedSlice(u.Object, "status", "currentMetrics")
	for _, m := range current {
		name, res, ok := hpaResourceMetric(m)
		if !ok {
			continue
		}
		cur, _ := res["current"].(map[string]any)
		if side := hpaMetricSide(cur); side != "" {
			currentByName[name] = side
		}
	}
	var parts []string
	metrics, _, _ := unstructured.NestedSlice(u.Object, "spec", "metrics")
	for _, m := range metrics {
		name, res, ok := hpaResourceMetric(m)
		if !ok {
			continue
		}
		tgt, _ := res["target"].(map[string]any)
		target := hpaMetricSide(tgt)
		if name == "" || target == "" {
			continue
		}
		cur := currentByName[name]
		if cur == "" {
			cur = "—"
		}
		parts = append(parts, fmt.Sprintf("%s %s / %s", name, cur, target))
	}
	if len(parts) == 0 {
		if t, ok := nestedNum(u.Object, "spec", "targetCPUUtilizationPercentage"); ok {
			cur := "—"
			if c, ok2 := nestedNum(u.Object, "status", "currentCPUUtilizationPercentage"); ok2 {
				cur = fmt.Sprintf("%d%%", c)
			}
			parts = append(parts, fmt.Sprintf("cpu %s / %d%%", cur, t))
		}
	}
	return strings.Join(parts, " · ")
}
