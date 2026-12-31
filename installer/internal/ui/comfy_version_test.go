package ui

import "testing"

func TestIsComfyVersionOutdated(t *testing.T) {
	cases := []struct {
		current string
		minReq  string
		want    bool
	}{
		{"0.48.0", "0.49.0", true},
		{"0.49.0", "0.49.0", false},
		{"0.50.0", "0.49.0", false},
		{"v0.48.9", "0.49.0", true},
		{"v0.49.0", "0.49.0", false},
		{"0.48", "0.49.0", true},
		{"0.49", "0.49.0", false},
		{"0.49.0-dev", "0.49.0", true},
		{"0.49.0.dev0", "0.49.0", true},
		{"0.49.1.dev0", "0.49.0", false},
		{"0.49.0rc1", "0.49.0", true},
		{"0.49.0.post1", "0.49.0", false},
		{"0.48.0.post1", "0.49.0", true},
		{"0.49.0+g1234abc", "0.49.0", false},
		{"0.48.0+g1234abc", "0.49.0", true},
		// Unknown or empty versions must never trigger an outdated warning.
		{"", "0.49.0", false},
		{"unknown", "0.49.0", false},
		{"dev", "0.49.0", false},
		{"git-abcdef", "0.49.0", false},
		{"0.48.0", "", false},
	}

	for _, tc := range cases {
		if got := isComfyVersionOutdated(tc.current, tc.minReq); got != tc.want {
			t.Errorf("isComfyVersionOutdated(%q, %q) = %v, want %v", tc.current, tc.minReq, got, tc.want)
		}
	}
}
