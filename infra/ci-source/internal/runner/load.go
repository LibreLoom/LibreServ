package runner

import (
	"math"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// maxLoadFactor caps how far a job's timeout may stretch. A loaded machine can
// be several times slower, but past this point something is wrong and a hung
// job should fail instead of waiting.
const maxLoadFactor = 2.5

// loadFactorFrom turns a 1-minute load average and a CPU count into a timeout
// multiplier: 1 or below means the machine is idle enough, and the result is
// clamped to [1, maxLoadFactor]. It is pure so the thresholds are testable.
func loadFactorFrom(load float64, cpus int) float64 {
	if cpus < 1 {
		cpus = 1
	}
	if !(load > 0) { // also catches NaN
		return 1
	}
	factor := load / float64(cpus)
	if factor <= 1 {
		return 1
	}
	if factor > maxLoadFactor {
		factor = maxLoadFactor
	}
	// One decimal keeps the log readable ("1.7x") without losing meaning.
	return math.Round(factor*10) / 10
}

// machineLoad returns the host's 1-minute load average. Anything unreadable
// (a non-Linux host, a restricted /proc) counts as idle: the fixed timeout in
// the test definition still applies.
func machineLoad() float64 {
	b, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(b))
	if len(fields) == 0 {
		return 0
	}
	load, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0
	}
	return load
}

// loadFactor is the multiplier for a job starting now.
func loadFactor() float64 {
	return loadFactorFrom(machineLoad(), runtime.NumCPU())
}

// timedByLoad scales a job's timeout by the current load, returning the
// timeout to use and the factor applied. A zero timeout stays zero (the test
// asked for none), and an idle machine returns the declared timeout unchanged.
func timedByLoad(d time.Duration) (time.Duration, float64) {
	factor := loadFactor()
	if d <= 0 || factor <= 1 {
		return d, factor
	}
	return time.Duration(float64(d) * factor), factor
}
