package runner

import (
	"testing"
	"time"
)

func TestLoadFactorFrom(t *testing.T) {
	cases := []struct {
		name string
		load float64
		cpus int
		want float64
	}{
		{"idle", 0.4, 8, 1},
		{"exactly full", 8, 8, 1},
		{"half again", 12, 8, 1.5},
		{"twice", 16, 8, 2},
		{"capped", 40, 8, maxLoadFactor},
		{"rounded", 13.3, 8, 1.7},
		{"no cpus", 4, 0, 2.5}, // a missing count reads as one CPU, so 4.0x clamps
		{"garbage load", -1, 8, 1},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := loadFactorFrom(c.load, c.cpus); got != c.want {
				t.Fatalf("loadFactorFrom(%v, %d) = %v, want %v", c.load, c.cpus, got, c.want)
			}
		})
	}
}

func TestTimedByLoadKeepsZero(t *testing.T) {
	if got, _ := timedByLoad(0); got != 0 {
		t.Fatalf("zero timeout became %v", got)
	}
}

func TestTimedByLoadScalesPastIdle(t *testing.T) {
	// This test's machine may or may not be loaded; assert the relationship
	// instead of a fixed number.
	base := 10 * time.Minute
	got, factor := timedByLoad(base)
	if factor < 1 || factor > maxLoadFactor {
		t.Fatalf("factor %v outside [1, %v]", factor, maxLoadFactor)
	}
	if want := time.Duration(float64(base) * factor); got != want {
		t.Fatalf("timeout = %v, want %v at %.1fx", got, want, factor)
	}
}
