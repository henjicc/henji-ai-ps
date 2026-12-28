package nativeui

import (
	"math"
	"testing"
)

func TestLightboxZoomAroundCursorPreservesAnchorPoint(t *testing.T) {
	fitW, fitH := ComputeLightboxFitSize(2000, 1000, 400, 400, 12)
	if fitW != 376 || fitH != 188 {
		t.Fatalf("unexpected fit size: %.0fx%.0f", fitW, fitH)
	}
	cur := LightboxViewport{Zoom: 1, TX: 0, TY: 0}
	next := ZoomAroundPoint(cur, 2.0, 50, -20, fitW, fitH, 400, 400)
	if next.Zoom != 2.0 {
		t.Fatalf("expected zoom 2.0, got %v", next.Zoom)
	}
	// Image point at cursor (50, -20) should remain anchored at cursor after zoom 2x -> tx=-50, ty=20
	if math.Abs(next.TX-(-50)) > 1e-6 || math.Abs(next.TY-0) > 1e-6 {
		// Note: scaledH = 188*2 = 376 <= stageH(400), so Y snaps cleanly to center 0!
		t.Fatalf("unexpected pan after cursor zoom: tx=%.2f ty=%.2f", next.TX, next.TY)
	}
	if z := ResolveWheelZoom(1.0, -120); z <= 1.2 || z >= 1.5 {
		t.Fatalf("unexpected wheel zoom-in step: %v", z)
	}
}

func TestTaskAttentionAndLiveProgressInvariants(t *testing.T) {
	t1 := SerializedTask{TaskID: "a", Status: "running", CreatedAt: 1000, EstimatedSeconds: 60, Progress: 10}
	att := ReconcileTaskAttention(TaskAttentionState{}, []SerializedTask{t1}, false)
	if !att.Initialized || len(att.UnreadCompletedIDs) != 0 {
		t.Fatalf("initial hydration should not mark unread: %+v", att)
	}
	t1Done := t1
	t1Done.Status = "completed"
	att = ReconcileTaskAttention(att, []SerializedTask{t1Done}, false)
	sum := ComputeTaskBadgeSummary(att, []SerializedTask{t1Done})
	if sum.BadgeKind != TaskBadgeCompleted || sum.BadgeCount != 1 {
		t.Fatalf("expected unread completed badge=1, got %+v", sum)
	}
	att = ReconcileTaskAttention(att, []SerializedTask{t1Done}, true)
	sum = ComputeTaskBadgeSummary(att, []SerializedTask{t1Done})
	if sum.BadgeKind != TaskBadgeNone {
		t.Fatalf("viewing tasks tab should clear unread badge, got %+v", sum)
	}
	if p := ComputeLiveTaskProgress(t1, 31000); p < 40 || p > 50 {
		t.Fatalf("expected elapsed progress ~45%%, got %d", p)
	}
}
