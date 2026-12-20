package main

import "testing"

func TestCallSummary(t *testing.T) {
	cases := []struct {
		state    string
		duration int32
		video    bool
		want     string
	}{
		{"missed", 0, false, "Llamada perdida"},
		{"incoming", 0, true, "Videollamada entrante"},
		{"outgoing", 0, false, "Llamada saliente"},
		{"ended", 42, false, "Llamada · 42 s"},
		{"accepted", 0, true, "Videollamada finalizada"},
		{"", 0, false, "Llamada"},
	}
	for _, tc := range cases {
		if got := callSummary(tc.state, tc.duration, tc.video); got != tc.want {
			t.Errorf("callSummary(%q,%d,%v) = %q; want %q", tc.state, tc.duration, tc.video, got, tc.want)
		}
	}
}
