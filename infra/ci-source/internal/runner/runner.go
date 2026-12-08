package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/docker/docker/api/types/container"
	"github.com/docker/docker/api/types/image"
	"github.com/docker/docker/client"

	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/config"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/tests"
)

type Runner struct {
	cli               *client.Client // nil when no container runtime is reachable
	runtimeErr        error          // why cli is nil, for the tests that need it
	cfg               *config.Config
	repoPath          string
	socketPath        string
	outputChan        chan OutputLine
	resultChan        chan *tests.TestResult
	workers           int
	cpuQuota          int64
	memoryLimit       int64
	nice              int
	jobs              int // slots the cpuQuota and memoryLimit are split between
	lifeline          *lifeline
	pool              *SlotPool // set when the bounds are universal: jobs take machine-wide slots
	pullMutex         sync.Mutex
	pulledImages      map[string]bool
	streamManager     *StreamManager
	runningContainers map[string]string
	containersMu      sync.RWMutex
	skippedTests      map[string]bool
	skippedMu         sync.RWMutex
	mode              RunMode // set from RunOptions.Mode for the length of a run
}

type OutputLine struct {
	TestID string
	Line   string
	Type   OutputType
}

type OutputType int

const (
	OutputStdout OutputType = iota
	OutputStderr
	OutputStatus
	OutputError
)

type RunOptions struct {
	TestIDs      []string
	Profile      string
	Parallelism  int
	FuzzDuration time.Duration
	FailFast     bool
	SkipTestChan chan string
	CPUQuota     int64
	MemoryLimit  int64
	Nice         int
	// Universal makes the limits machine-wide: every job takes one of
	// Parallelism shared slots, so concurrent ci runs together stay in bounds.
	// Otherwise the limits cover this run alone.
	Universal bool
	// Mode decides where each test runs. ModeAuto (the zero value) runs a test
	// on the host when this machine can run it and in its container when it
	// cannot; ModeHost and ModeContainer force one or the other. A test that
	// declares Container: "host" always runs on the host — a container cannot
	// run it at all.
	Mode RunMode
}

func NewRunner(cfg *config.Config) (*Runner, error) {
	repoPath, err := findRepoRoot()
	if err != nil {
		return nil, fmt.Errorf("failed to find repo root: %w", err)
	}

	r := &Runner{
		cfg:               cfg,
		repoPath:          repoPath,
		outputChan:        make(chan OutputLine, 1000),
		resultChan:        make(chan *tests.TestResult, 100),
		workers:           cfg.Parallelism,
		pulledImages:      make(map[string]bool),
		streamManager:     NewStreamManager(),
		runningContainers: make(map[string]string),
		skippedTests:      make(map[string]bool),
	}

	// The runtime is connected lazily: a run that stays on the host never needs
	// it, and `ci check` is host-first, so a machine without podman must still
	// be able to lint and typecheck. The error is kept for the tests that do
	// need a container, which report it as their own failure.
	hostURI, socketPath, err := findRuntimeSocket()
	if err != nil {
		r.runtimeErr = err
	} else if cli, err := client.NewClientWithOpts(client.WithHost(hostURI), client.WithAPIVersionNegotiation()); err != nil {
		r.runtimeErr = fmt.Errorf("failed to create runtime client (%s): %w", hostURI, err)
	} else {
		r.cli = cli
		r.socketPath = socketPath
		r.cleanupOrphanedContainers()
	}

	// Without the lifeline, containers just don't stop themselves when ci dies.
	if l, err := newLifeline(filepath.Join(repoPath, ".cache")); err == nil {
		r.lifeline = l
	}

	return r, nil
}

// ownerLabel records the pid of the ci process that created a container, so a
// second ci running alongside only cleans up containers whose owner is gone.
const ownerLabel = "sol.ci.owner"

// ownerAlive reports whether the ci process with this pid is still running.
func ownerAlive(pid string) bool {
	n, err := strconv.Atoi(pid)
	if err != nil || n <= 0 {
		return false
	}
	err = syscall.Kill(n, 0)
	return err == nil || err == syscall.EPERM
}

func (r *Runner) cleanupOrphanedContainers() {
	ctx := context.Background()
	containers, err := r.cli.ContainerList(ctx, container.ListOptions{All: true})
	if err != nil {
		return
	}

	for _, c := range containers {
		if c.Labels["sol.ci"] == "true" && !ownerAlive(c.Labels[ownerLabel]) {
			r.cli.ContainerStop(ctx, c.ID, container.StopOptions{Timeout: intPtr(1)})
			r.cli.ContainerRemove(ctx, c.ID, container.RemoveOptions{Force: true})
		}
	}
}

func intPtr(i int) *int {
	return &i
}

func (r *Runner) OutputChan() <-chan OutputLine {
	return r.outputChan
}

func (r *Runner) ResultChan() <-chan *tests.TestResult {
	return r.resultChan
}

func (r *Runner) Run(ctx context.Context, opts RunOptions) *RunSummary {
	r.streamManager.Clear()

	var testList []*tests.Test
	if opts.Profile != "" {
		testList = config.GetTestsForProfile(opts.Profile)
	} else if len(opts.TestIDs) > 0 {
		testList = tests.DefaultRegistry.GetByIDs(opts.TestIDs)
	} else {
		testList = tests.DefaultRegistry.List()
	}

	if opts.Parallelism > 0 {
		r.workers = opts.Parallelism
	}

	// Store resource limits for container creation
	r.cpuQuota = opts.CPUQuota
	r.memoryLimit = opts.MemoryLimit
	r.nice = opts.Nice
	r.mode = opts.Mode

	// The limits cover the whole run (or the whole machine, when universal), so
	// each job gets an equal share. Never plan for more jobs than the CPU budget
	// has whole cores.
	slots := config.CapJobs(r.workers, r.cpuQuota)
	workerCount := min(slots, len(testList))
	r.pool = nil
	if opts.Universal {
		pool, err := NewSlotPool(slots)
		if err != nil {
			r.outputChan <- OutputLine{Type: OutputError, Line: fmt.Sprintf("cannot share job slots with other runs (%v); limits cover this run only", err)}
		} else {
			r.pool = pool
		}
	}
	if r.pool != nil {
		r.jobs = slots
	} else {
		r.jobs = max(workerCount, 1)
	}

	// Pre-warm the shared caches for the selected tests. This turns the
	// cold-cache, concurrent go-mod download storm that flakes the quick
	// profile into one cachable pass per module, and gives every node test
	// workdir one warmed npm install instead of a cold install per test.
	// Warms run in parallel, bounded by the same job slots as the tests.
	// They populate the container-side caches, so a run that stays on the host
	// has nothing to warm.
	if r.needsContainers(testList) {
		r.warmCaches(ctx, testList)
	}

	summary := &RunSummary{
		StartTime: time.Now(),
		Results:   make(map[string]*tests.TestResult),
	}

	pending := make(chan *tests.Test, len(testList))
	for _, t := range testList {
		pending <- t
	}
	close(pending)

	var wg sync.WaitGroup
	results := make(chan *tests.TestResult, len(testList))
	stopFlag := &atomicBool{}

	for i := 0; i < workerCount; i++ {
		wg.Add(1)
		go r.worker(ctx, &wg, pending, results, stopFlag, opts.FailFast, opts.FuzzDuration, opts.SkipTestChan)
	}

	go func() {
		wg.Wait()
		close(results)
	}()

	for result := range results {
		summary.Results[result.TestID] = result
		r.resultChan <- result

		if opts.FailFast && result.Status == tests.StatusFailed {
			stopFlag.Set(true)
		}
	}

	summary.EndTime = time.Now()
	summary.Duration = summary.EndTime.Sub(summary.StartTime)
	r.calculateSummaryStats(summary)

	return summary
}

func (r *Runner) worker(
	ctx context.Context,
	wg *sync.WaitGroup,
	pending <-chan *tests.Test,
	results chan<- *tests.TestResult,
	stopFlag *atomicBool,
	failFast bool,
	fuzzDuration time.Duration,
	skipTestChan chan string,
) {
	defer wg.Done()

	for t := range pending {
		if stopFlag.Get() {
			results <- &tests.TestResult{
				TestID:    t.ID,
				Name:      t.Name,
				Status:    tests.StatusSkipped,
				StartTime: time.Now(),
				EndTime:   time.Now(),
			}
			continue
		}

		if r.shouldSkip(t.ID) {
			results <- &tests.TestResult{
				TestID:    t.ID,
				Name:      t.Name,
				Status:    tests.StatusSkipped,
				StartTime: time.Now(),
				EndTime:   time.Now(),
				Error:     "Skipped by user",
			}
			continue
		}

		release, err := r.acquireSlot(ctx, t.ID)
		if err != nil {
			results <- &tests.TestResult{
				TestID:    t.ID,
				Name:      t.Name,
				Status:    tests.StatusSkipped,
				StartTime: time.Now(),
				EndTime:   time.Now(),
				Error:     "Cancelled while waiting for a free job slot",
			}
			continue
		}
		result := r.runTest(ctx, t, fuzzDuration, skipTestChan)
		release()
		results <- result

		if failFast && result.Status == tests.StatusFailed {
			stopFlag.Set(true)
		}
	}
}

// acquireSlot takes a machine-wide job slot when the bounds are universal, and
// is a no-op otherwise.
func (r *Runner) acquireSlot(ctx context.Context, testID string) (func(), error) {
	if r.pool == nil {
		return func() {}, nil
	}
	return r.pool.Acquire(ctx, func() {
		r.outputChan <- OutputLine{TestID: testID, Type: OutputStatus, Line: "waiting for a free job slot (other ci runs are using them)"}
	})
}

// jobCPUQuota is one job's share of the run's CPU limit (0 = unlimited).
func (r *Runner) jobCPUQuota() int64 {
	if r.cpuQuota <= 0 {
		return 0
	}
	return max(r.cpuQuota/int64(max(r.jobs, 1)), 10000)
}

// jobMemoryLimit is one job's share of the run's memory limit (0 = unlimited).
func (r *Runner) jobMemoryLimit() int64 {
	if r.memoryLimit <= 0 {
		return 0
	}
	return r.memoryLimit / int64(max(r.jobs, 1))
}

// throttleHostCmd applies the run's performance limits to a host-run test
// (containers get theirs from the container runtime). With no limits set the
// command is left exactly as is.
func (r *Runner) throttleHostCmd(cmd *exec.Cmd) (warning string) {
	args, env, warning := hostThrottle(cmd.Args, r.jobCPUQuota(), r.jobMemoryLimit(), r.nice, exec.LookPath)
	if len(args) != len(cmd.Args) {
		cmd.Path, cmd.Args = args[0], args
	}
	cmd.Env = append(cmd.Env, env...)
	return warning
}

// runHostTest executes a test command directly on the host (no container),
// for tests whose Container is the sentinel "host". Used by podman-build,
// which needs the host podman binary and can't reach a mounted socket under
// SELinux. Output is captured (not streamed live) and replayed on completion.
// hostCommand rewrites the container paths a test command names (/cache) to
// the runner's real cache dir, for host execution. Without this, a lint that
// writes --cache-location /cache/... fails on the host.
func (r *Runner) hostCommand(command string) string {
	cacheDir := filepath.Join(r.repoPath, ".cache")
	return strings.ReplaceAll(command, "/cache/", cacheDir+"/")
}

// hostEnv rewrites a test's container-path env vars for host execution.
func (r *Runner) hostEnv(env []string) []string {
	cacheDir := filepath.Join(r.repoPath, ".cache")
	out := make([]string, 0, len(env))
	for _, kv := range env {
		key, val, ok := strings.Cut(kv, "=")
		if !ok {
			out = append(out, kv)
			continue
		}
		if strings.HasPrefix(val, "/cache") {
			val = cacheDir + strings.TrimPrefix(val, "/cache")
		}
		if strings.HasPrefix(val, "/repo") {
			val = r.repoPath + strings.TrimPrefix(val, "/repo")
		}
		out = append(out, key+"="+val)
	}
	return out
}

func (r *Runner) runHostTest(ctx context.Context, t *tests.Test) *tests.TestResult {
	result := &tests.TestResult{
		TestID:    t.ID,
		Name:      t.Name,
		Status:    tests.StatusRunning,
		StartTime: time.Now(),
	}
	r.resultChan <- result
	r.outputChan <- OutputLine{TestID: t.ID, Type: OutputStatus, Line: "running on host..."}

	// A release build alongside the gate can slow a job several times over;
	// stretch its budget with the machine's load so it fails on real defects,
	// not on the wall clock. The factor is printed so a long run explains itself.
	timeout, factor := timedByLoad(t.Timeout)
	if factor > 1 && t.Timeout > 0 {
		r.outputChan <- OutputLine{TestID: t.ID, Type: OutputStatus, Line: fmt.Sprintf(
			"machine is loaded (%.1fx): timeout %s -> %s",
			factor, t.Timeout.Round(time.Second), timeout.Round(time.Second))}
	}
	testCtx := ctx
	if timeout > 0 {
		var cancel context.CancelFunc
		testCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	guarded := hostCommand(r.hostCommand(t.Command), r.lifeline.hostPath())
	cmd := exec.CommandContext(testCtx, guarded[0], guarded[1:]...)
	// Its own process group, so a timeout or a dead ci stops everything the
	// test started, not just the shell.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.Dir = r.repoPath
	if t.WorkDir != "" {
		if rel, ok := strings.CutPrefix(t.WorkDir, "/repo"); ok {
			cmd.Dir = filepath.Join(r.repoPath, strings.TrimPrefix(rel, "/"))
		} else if filepath.IsAbs(t.WorkDir) {
			cmd.Dir = t.WorkDir
		} else {
			cmd.Dir = filepath.Join(r.repoPath, t.WorkDir)
		}
	}
	// Tests declare container paths (/cache, /repo). On the host those are the
	// runner's real cache dir and the checkout, so rewrite them; otherwise a
	// Go test dies with "could not create module cache: mkdir /cache".
	cmd.Env = append(os.Environ(), r.hostEnv(t.Env)...)
	if warning := r.throttleHostCmd(cmd); warning != "" {
		r.outputChan <- OutputLine{TestID: t.ID, Type: OutputStatus, Line: warning}
	}

	output, err := streamHostCommand(cmd, func(line string) {
		r.streamManager.AddLine(t.ID, line)
		r.outputChan <- OutputLine{TestID: t.ID, Type: OutputStdout, Line: line}
	})
	result.Output = output
	result.EndTime = time.Now()
	result.Duration = result.EndTime.Sub(result.StartTime)
	if err == nil {
		result.Status = tests.StatusPassed
	} else if exitErr, ok := err.(*exec.ExitError); ok {
		result.ExitCode = exitErr.ExitCode()
		result.Status = tests.StatusFailed
	} else {
		result.ExitCode = 1
		result.Status = tests.StatusFailed
		result.Error = err.Error()
	}
	return result
}

func (r *Runner) runTest(ctx context.Context, t *tests.Test, fuzzDuration time.Duration, skipTestChan <-chan string) *tests.TestResult {
	result := &tests.TestResult{
		TestID:    t.ID,
		Name:      t.Name,
		Status:    tests.StatusRunning,
		StartTime: time.Now(),
	}

	r.resultChan <- result

	r.outputChan <- OutputLine{
		TestID: t.ID,
		Type:   OutputStatus,
		Line:   "starting...",
	}

	// Where this test runs is decided per test, so one run can mix the two:
	// a test that declares Container: "host" always runs on the host (a
	// container cannot run it at all), ModeHost and ModeContainer force their
	// side, and ModeAuto asks this machine whether it can run the command.
	onHost, why := r.hostDecision(t)
	if onHost {
		return r.runHostTest(ctx, t)
	}
	if why != "" {
		r.outputChan <- OutputLine{
			TestID: t.ID,
			Type:   OutputStatus,
			Line:   fmt.Sprintf("running in its container (%s)", why),
		}
	}

	if r.cli == nil {
		result.Status = tests.StatusFailed
		result.Error = fmt.Sprintf("%s needs a container, but no container runtime is available: %v", t.ID, r.runtimeErr)
		result.EndTime = time.Now()
		result.Duration = result.EndTime.Sub(result.StartTime)
		return result
	}

	if err := r.pullImageIfNeeded(ctx, t.Container); err != nil {
		result.Status = tests.StatusFailed
		result.Error = fmt.Sprintf("failed to pull image: %v", err)
		result.EndTime = time.Now()
		result.Duration = result.EndTime.Sub(result.StartTime)
		return result
	}

	containerID, err := r.createContainer(ctx, t, fuzzDuration)
	if err != nil {
		result.Status = tests.StatusFailed
		result.Error = fmt.Sprintf("failed to create container: %v", err)
		result.EndTime = time.Now()
		result.Duration = result.EndTime.Sub(result.StartTime)
		return result
	}
	result.ContainerID = containerID

	r.containersMu.Lock()
	r.runningContainers[t.ID] = containerID
	r.containersMu.Unlock()

	defer func() {
		r.containersMu.Lock()
		delete(r.runningContainers, t.ID)
		r.containersMu.Unlock()
		r.cleanupContainer(ctx, containerID)
	}()

	if err := r.cli.ContainerStart(ctx, containerID, container.StartOptions{}); err != nil {
		result.Status = tests.StatusFailed
		result.Error = fmt.Sprintf("failed to start container: %v", err)
		result.EndTime = time.Now()
		result.Duration = result.EndTime.Sub(result.StartTime)
		return result
	}
	if r.nice > 0 {
		setContainerIdleClass(ctx, r.cli, containerID)
	}

	outputDone := make(chan struct{})
	go r.streamOutput(ctx, containerID, t.ID, outputDone)

	// Apply test timeout if configured
	testCtx := ctx
	effectiveTimeout := t.Timeout
	if t.Type == tests.TestTypeFuzz && fuzzDuration > 0 {
		fuzzTimeout := fuzzDuration + 10*time.Minute
		if fuzzTimeout > effectiveTimeout {
			effectiveTimeout = fuzzTimeout
		}
	}
	effectiveTimeout, factor := timedByLoad(effectiveTimeout)
	if factor > 1 && effectiveTimeout > 0 {
		r.outputChan <- OutputLine{TestID: t.ID, Type: OutputStatus, Line: fmt.Sprintf(
			"machine is loaded (%.1fx): timeout %s -> %s",
			factor, t.Timeout.Round(time.Second), effectiveTimeout.Round(time.Second))}
	}
	if effectiveTimeout > 0 {
		var cancel context.CancelFunc
		testCtx, cancel = context.WithTimeout(ctx, effectiveTimeout)
		defer cancel()
	}

	skipRequested := make(chan struct{})
	if skipTestChan != nil {
		go func() {
			for {
				select {
				case sid := <-skipTestChan:
					if sid == t.ID || sid == "*" {
						close(skipRequested)
						r.cleanupContainer(ctx, containerID)
						return
					}
					// Signal for different test - mark it as skipped
					if sid != "" {
						r.markSkipped(sid)
					}
				case <-ctx.Done():
					return
				}
			}
		}()
	}

	waitCh, errCh := r.cli.ContainerWait(testCtx, containerID, container.WaitConditionNotRunning)

	var exitCode int64
	containerExited := make(chan struct{})
	go func() {
		select {
		case waitResp := <-waitCh:
			exitCode = waitResp.StatusCode
		case err := <-errCh:
			r.outputChan <- OutputLine{
				TestID: t.ID,
				Type:   OutputError,
				Line:   fmt.Sprintf("container wait error: %v", err),
			}
			exitCode = 1
		case <-ctx.Done():
			r.outputChan <- OutputLine{
				TestID: t.ID,
				Type:   OutputError,
				Line:   "context cancelled",
			}
			exitCode = 1
		}
		close(containerExited)
	}()

	checkSkipTicker := time.NewTicker(100 * time.Millisecond)
	defer checkSkipTicker.Stop()

waitLoop:
	for {
		select {
		case <-containerExited:
			break waitLoop
		case <-skipRequested:
			r.outputChan <- OutputLine{
				TestID: t.ID,
				Type:   OutputStatus,
				Line:   "halting...",
			}
			result.Status = tests.StatusHalting

			r.forceStopContainer(ctx, containerID)
			r.waitForContainerStopped(ctx, containerID)

			r.resultChan <- result

			r.outputChan <- OutputLine{
				TestID: t.ID,
				Type:   OutputStatus,
				Line:   "skipped",
			}

			select {
			case <-outputDone:
			case <-time.After(1 * time.Second):
			}
			r.fetchRemainingLogs(ctx, containerID, t.ID)
			result.Status = tests.StatusSkipped
			result.Error = "Skipped by user"
			result.EndTime = time.Now()
			result.Duration = result.EndTime.Sub(result.StartTime)
			result.ExitCode = -1
			return result
		case <-checkSkipTicker.C:
			if r.shouldSkip(t.ID) {
				r.outputChan <- OutputLine{
					TestID: t.ID,
					Type:   OutputStatus,
					Line:   "halting...",
				}
				result.Status = tests.StatusHalting

				r.forceStopContainer(ctx, containerID)
				r.waitForContainerStopped(ctx, containerID)

				r.resultChan <- result

				r.outputChan <- OutputLine{
					TestID: t.ID,
					Type:   OutputStatus,
					Line:   "skipped",
				}

				select {
				case <-outputDone:
				case <-time.After(1 * time.Second):
				}
				r.fetchRemainingLogs(ctx, containerID, t.ID)
				result.Status = tests.StatusSkipped
				result.Error = "Skipped by user"
				result.EndTime = time.Now()
				result.Duration = result.EndTime.Sub(result.StartTime)
				result.ExitCode = -1
				return result
			}
		}
	}

	// Wait for log stream to finish (with timeout for slow flushes like race detection)
	select {
	case <-outputDone:
	case <-time.After(2 * time.Second):
	}

	// Also fetch any remaining logs after container stops
	r.fetchRemainingLogs(ctx, containerID, t.ID)

	// Check if skip was requested while container was exiting
	if r.shouldSkip(t.ID) {
		result.Status = tests.StatusSkipped
		result.Error = "Skipped by user"
		result.EndTime = time.Now()
		result.Duration = result.EndTime.Sub(result.StartTime)
		result.ExitCode = -1
		result.Output = r.streamManager.GetOutput(t.ID)
		return result
	}

	result.ExitCode = int(exitCode)
	result.EndTime = time.Now()
	result.Duration = result.EndTime.Sub(result.StartTime)

	if exitCode == 0 {
		result.Status = tests.StatusPassed
	} else {
		result.Status = tests.StatusFailed
	}

	result.Output = r.streamManager.GetOutput(t.ID)

	return result
}

func (r *Runner) pullImageIfNeeded(ctx context.Context, imageRef string) error {
	r.pullMutex.Lock()
	defer r.pullMutex.Unlock()

	if r.pulledImages[imageRef] {
		return nil
	}

	// Images under LocalImagePrefix are built from this repo's Containerfiles
	// rather than pulled: they carry toolchains no registry publishes (Luna's
	// Rust + Node + Android + GTK set). Built once per run, then reused.
	if name, ok := localImageName(imageRef); ok {
		if err := r.buildLocalImage(ctx, name, imageRef); err != nil {
			return err
		}
		r.pulledImages[imageRef] = true
		return nil
	}

	r.outputChan <- OutputLine{
		TestID: "",
		Type:   OutputStatus,
		Line:   fmt.Sprintf("pulling image %s...", imageRef),
	}

	reader, err := r.cli.ImagePull(ctx, imageRef, image.PullOptions{})
	if err != nil {
		return err
	}
	defer reader.Close()

	io.Copy(io.Discard, reader)

	r.pulledImages[imageRef] = true
	return nil
}

// localImageName returns the image directory name for a local image reference
// (see tests.LocalImagePrefix).
func localImageName(imageRef string) (string, bool) {
	name, ok := strings.CutPrefix(imageRef, tests.LocalImagePrefix)
	if !ok || name == "" || strings.Contains(name, "/") {
		return "", false
	}
	return name, true
}

// buildLocalImage builds a repo-defined image with podman when it is missing.
// The image is tagged exactly as the test names it, so a second run reuses it
// and a rebuild only happens after `podman rmi` (or a fresh machine).
func (r *Runner) buildLocalImage(ctx context.Context, name, imageRef string) error {
	if _, _, err := r.cli.ImageInspectWithRaw(ctx, imageRef); err == nil {
		return nil
	}

	dir := filepath.Join(r.repoPath, "infra", "ci-source", "images", name)
	containerfile := filepath.Join(dir, "Containerfile")
	if _, err := os.Stat(containerfile); err != nil {
		return fmt.Errorf("local image %q: no Containerfile at %s", imageRef, containerfile)
	}

	r.outputChan <- OutputLine{
		TestID: "",
		Type:   OutputStatus,
		Line:   fmt.Sprintf("building image %s (first run only)...", imageRef),
	}

	cmd := exec.CommandContext(ctx, "podman", "build", "--layers",
		"--tag", imageRef, "--file", containerfile, dir)
	cmd.Env = os.Environ()
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("build local image %q: %w\n%s", imageRef, err, tailLines(string(out), 40))
	}
	return nil
}

// tailLines returns the last n lines of s, so a failed build reports the
// useful end of its log instead of the whole thing.
func tailLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

func (r *Runner) createContainer(ctx context.Context, t *tests.Test, fuzzDuration time.Duration) (string, error) {
	env := make([]string, len(t.Env))
	copy(env, t.Env)

	if t.Type == tests.TestTypeFuzz && fuzzDuration > 0 {
		env = append(env, fmt.Sprintf("FUZZ_DURATION=%s", fuzzDuration))
	}
	// Size build tools to this job's CPU share; they would otherwise start one
	// worker per host core and just wait on the container's quota.
	env = append(env, parallelismEnv(r.jobCPUQuota())...)

	cacheDir := filepath.Join(r.repoPath, ".cache")
	os.MkdirAll(cacheDir, 0755)

	// Bind mounts use the :z SELinux relabel option so containers can read the
	// repo under SELinux-enforcing hosts (required by Podman rootless; harmless
	// for Docker). The shared :z (not private :Z) is used because several test
	// containers mount the same repo in parallel. The structured mount.Mount API
	// can't express :z, so we use HostConfig.Binds ("src:dst[:opts]").
	binds := []string{
		r.repoPath + ":/repo:z",
		cacheDir + ":/cache:z",
	}

	// Node tests share one warmed node_modules and one npm cache per workdir
	// (populated by warmCaches before the workers start), so every test that
	// touches the same project skips a full cold install.
	if isNpmTest(t) {
		for _, workDir := range r.npmWorkDirs(t.WorkDir) {
			shared := filepath.Join(cacheDir, "npm", npmCacheSlug(t.Container, workDir))
			os.MkdirAll(filepath.Join(shared, "node_modules"), 0755)
			binds = append(binds, filepath.Join(shared, "node_modules")+":"+workDir+"/node_modules:z")
		}
		primary := filepath.Join("npm", npmCacheSlug(t.Container, t.WorkDir), "npm-cache")
		os.MkdirAll(filepath.Join(cacheDir, primary), 0755)
		env = append(env, "NPM_CONFIG_CACHE=/cache/"+filepath.ToSlash(primary))
		// Node sizes its heap from the cgroup, which is far too small for a
		// vite build under a bounded job; give it half the job's share.
		if m := r.jobMemoryLimit(); m > 0 {
			heapMB := m / 2 / 1024 / 1024
			if heapMB < 1024 {
				heapMB = 1024
			}
			env = append(env, fmt.Sprintf("NODE_OPTIONS=--max-old-space-size=%d", heapMB))
		}
	}

	// Go tests share one apk package cache, so the per-test `apk add` (gcc,
	// musl-dev, ...) restores from the cache instead of re-downloading.
	if strings.HasPrefix(t.Container, "golang:") {
		apkCache := filepath.Join(cacheDir, "apk")
		os.MkdirAll(apkCache, 0755)
		binds = append(binds, apkCache+":/etc/apk/cache:z")
	}

	config := &container.Config{
		Image:      t.Container,
		Cmd:        containerCommand(t.Command, r.nice, r.lifeline.name()),
		WorkingDir: t.WorkDir,
		Env:        env,
		Tty:        false,
		Labels:     map[string]string{"sol.ci": "true", ownerLabel: strconv.Itoa(os.Getpid())},
	}

	hostConfig := &container.HostConfig{
		Binds: binds,
		Tmpfs: t.Tmpfs,
	}

	// A repo-built image runs as the invoking user, not root. Two reasons:
	// root ignores the permission bits, so tests that make a directory
	// unwritable (lunad's read-only drive handling) would silently pass a write
	// they must refuse; and rootless podman maps container root to a subuid that
	// cannot write the host user's build artifacts. keep-id is what makes the
	// mapping right — setting Config.User alone maps to a subuid.
	if _, ok := localImageName(t.Container); ok {
		hostConfig.UsernsMode = "keep-id"
		env = append(env, "HOME=/tmp")
		config.Env = env
	}

	// Apply resource limits if configured
	if q := r.jobCPUQuota(); q > 0 {
		hostConfig.CPUQuota = q
		hostConfig.CPUPeriod = cpuPeriod
	}
	if m := r.jobMemoryLimit(); m > 0 {
		hostConfig.Memory = m
	}
	// Lower priority = smaller share of CPU when the machine is contended.
	if r.nice >= 15 {
		hostConfig.CPUShares = 128
	} else if r.nice > 0 {
		hostConfig.CPUShares = 512
	}

	resp, err := r.cli.ContainerCreate(ctx, config, hostConfig, nil, nil, "")
	if err != nil {
		return "", err
	}

	return resp.ID, nil
}

// setContainerIdleClass puts a started container's processes in the idle
// scheduling class, so they run only when the desktop isn't using the CPU.
// The CPU quota still caps them; this decides who wins when both want the same
// core. A few sweeps catch the command the wrapper starts just after the
// container does; later children inherit the class from their parent. Best
// effort: no chrt, cgroup v1, or a process that exits mid-sweep is ignored.
func setContainerIdleClass(ctx context.Context, cli client.APIClient, containerID string) {
	insp, err := cli.ContainerInspect(ctx, containerID)
	if err != nil || insp.State == nil || insp.State.Pid <= 0 {
		return
	}
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/cgroup", insp.State.Pid))
	if err != nil {
		return
	}
	path, ok := strings.CutPrefix(strings.TrimSpace(string(data)), "0::")
	if !ok || path == "" {
		return
	}
	procs := filepath.Join("/sys/fs/cgroup", path, "cgroup.procs")
	for range 4 {
		pids, err := os.ReadFile(procs)
		if err != nil {
			return
		}
		for _, pid := range strings.Fields(string(pids)) {
			_ = exec.Command("chrt", "-i", "-p", "0", pid).Run()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(150 * time.Millisecond):
		}
	}
}

func (r *Runner) streamOutput(ctx context.Context, containerID, testID string, done chan struct{}) {
	defer close(done)

	options := container.LogsOptions{
		ShowStdout: true,
		ShowStderr: true,
		Follow:     true,
		Timestamps: false,
	}

	reader, err := r.cli.ContainerLogs(ctx, containerID, options)
	if err != nil {
		r.outputChan <- OutputLine{
			TestID: testID,
			Type:   OutputError,
			Line:   fmt.Sprintf("failed to get logs: %v", err),
		}
		return
	}
	defer reader.Close()

	// Accumulate partial data across reads
	var buffer []byte
	buf := make([]byte, 4096)

	for {
		n, err := reader.Read(buf)
		if n > 0 {
			buffer = append(buffer, buf[:n]...)

			// Parse complete frames from buffer
			for len(buffer) >= 8 {
				// Docker log format: [stream_type(1), padding(3), length(4)] followed by payload
				header := buffer[:8]
				payloadLen := int(header[4])<<24 | int(header[5])<<16 | int(header[6])<<8 | int(header[7])

				if len(buffer) < 8+payloadLen {
					// Not enough data yet, wait for more
					break
				}

				payload := buffer[8 : 8+payloadLen]
				lines := strings.Split(string(payload), "\n")
				for _, line := range lines {
					if line != "" {
						r.streamManager.AddLine(testID, line)
						r.outputChan <- OutputLine{
							TestID: testID,
							Type:   OutputStdout,
							Line:   line,
						}
					}
				}
				buffer = buffer[8+payloadLen:]
			}
		}
		if err != nil {
			break
		}
	}

	// Small delay to ensure any final log data is processed
	time.Sleep(100 * time.Millisecond)

	// Process any remaining data in buffer
	for len(buffer) >= 8 {
		header := buffer[:8]
		payloadLen := int(header[4])<<24 | int(header[5])<<16 | int(header[6])<<8 | int(header[7])
		if len(buffer) < 8+payloadLen {
			break
		}
		payload := buffer[8 : 8+payloadLen]
		lines := strings.Split(string(payload), "\n")
		for _, line := range lines {
			if line != "" {
				r.streamManager.AddLine(testID, line)
				r.outputChan <- OutputLine{
					TestID: testID,
					Type:   OutputStdout,
					Line:   line,
				}
			}
		}
		buffer = buffer[8+payloadLen:]
	}
}

func (r *Runner) fetchRemainingLogs(ctx context.Context, containerID, testID string) {
	options := container.LogsOptions{
		ShowStdout: true,
		ShowStderr: true,
		Follow:     false,
		Timestamps: false,
	}

	reader, err := r.cli.ContainerLogs(ctx, containerID, options)
	if err != nil {
		return
	}
	defer reader.Close()

	var buffer []byte
	buf := make([]byte, 4096)

	for {
		n, err := reader.Read(buf)
		if n > 0 {
			buffer = append(buffer, buf[:n]...)

			// Parse complete frames from buffer
			for len(buffer) >= 8 {
				header := buffer[:8]
				payloadLen := int(header[4])<<24 | int(header[5])<<16 | int(header[6])<<8 | int(header[7])

				if len(buffer) < 8+payloadLen {
					break
				}

				payload := buffer[8 : 8+payloadLen]
				lines := strings.Split(string(payload), "\n")
				for _, line := range lines {
					if line != "" {
						r.streamManager.AddLine(testID, line)
					}
				}
				buffer = buffer[8+payloadLen:]
			}
		}
		if err != nil {
			break
		}
	}
}

func (r *Runner) StopTest(testID string) {}

func (r *Runner) cleanupContainer(ctx context.Context, containerID string) {
	timeout := 5
	_ = r.cli.ContainerStop(ctx, containerID, container.StopOptions{Timeout: &timeout})
	_ = r.cli.ContainerRemove(ctx, containerID, container.RemoveOptions{})
}

func (r *Runner) forceStopContainer(ctx context.Context, containerID string) {
	timeout := 1
	_ = r.cli.ContainerStop(ctx, containerID, container.StopOptions{Timeout: &timeout})
	_ = r.cli.ContainerRemove(ctx, containerID, container.RemoveOptions{})
}

func (r *Runner) waitForContainerStopped(ctx context.Context, containerID string) bool {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	timeout := time.After(10 * time.Second)
	for {
		select {
		case <-timeout:
			return false
		case <-ticker.C:
			insp, err := r.cli.ContainerInspect(ctx, containerID)
			if err != nil {
				return true
			}
			if !insp.State.Running {
				return true
			}
		}
	}
}

func (r *Runner) StopAllContainers() {
	r.containersMu.Lock()
	containers := make(map[string]string)
	for testID, containerID := range r.runningContainers {
		containers[testID] = containerID
	}
	r.containersMu.Unlock()

	for testID, containerID := range containers {
		r.cleanupContainer(context.Background(), containerID)
		r.containersMu.Lock()
		delete(r.runningContainers, testID)
		r.containersMu.Unlock()
	}
}

func (r *Runner) Close() error {
	r.StopAllContainers()
	r.lifeline.close()
	if r.cli == nil {
		return nil
	}
	return r.cli.Close()
}

func (r *Runner) shouldSkip(testID string) bool {
	r.skippedMu.RLock()
	defer r.skippedMu.RUnlock()
	return r.skippedTests[testID]
}

func (r *Runner) markSkipped(testID string) {
	r.skippedMu.Lock()
	defer r.skippedMu.Unlock()
	r.skippedTests[testID] = true
}

func (r *Runner) calculateSummaryStats(summary *RunSummary) {
	for _, result := range summary.Results {
		switch result.Status {
		case tests.StatusPassed:
			summary.Passed++
		case tests.StatusFailed:
			summary.Failed++
		case tests.StatusSkipped:
			summary.Skipped++
		case tests.StatusTimeout:
			summary.Timeout++
		}
	}
	summary.Total = len(summary.Results)
}

type RunSummary struct {
	StartTime time.Time
	EndTime   time.Time
	Duration  time.Duration
	Results   map[string]*tests.TestResult
	Total     int
	Passed    int
	Failed    int
	Skipped   int
	Timeout   int
}

type atomicBool struct {
	value bool
	mu    sync.RWMutex
}

func (a *atomicBool) Get() bool {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.value
}

func (a *atomicBool) Set(v bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.value = v
}

// findRuntimeSocket discovers the container runtime socket, preferring
// Podman's Docker-compatible API (rootless, then rootful) and falling back to
// the Docker daemon. It returns a DOCKER_HOST-style URI and the raw socket
// path (the latter is bind-mounted into containers that need a runtime, e.g.
// the docker-build test). It will try to start the rootless Podman socket via
// systemd if it isn't already listening.
func findRuntimeSocket() (hostURI, socketPath string, err error) {
	if h := os.Getenv("DOCKER_HOST"); h != "" {
		return h, socketPathFromHost(h), nil
	}

	// Podman rootless socket (preferred).
	if run := os.Getenv("XDG_RUNTIME_DIR"); run != "" {
		sp := filepath.Join(run, "podman", "podman.sock")
		if ensurePodmanSocket(sp) {
			return "unix://" + sp, sp, nil
		}
	}

	// Podman rootful socket.
	if _, statErr := os.Stat("/run/podman/podman.sock"); statErr == nil {
		return "unix:///run/podman/podman.sock", "/run/podman/podman.sock", nil
	}

	// Docker daemon fallback.
	if _, statErr := os.Stat("/var/run/docker.sock"); statErr == nil {
		return "unix:///var/run/docker.sock", "/var/run/docker.sock", nil
	}

	return "", "", fmt.Errorf("no container runtime socket found (tried podman rootless/rootful and docker); start one with `systemctl --user start podman.socket`")
}

// ensurePodmanSocket returns true if sp exists (and is listening). If the
// socket is absent it tries to start the rootless Podman API service via
// systemd (best-effort).
func ensurePodmanSocket(sp string) bool {
	if _, err := os.Stat(sp); err == nil {
		return true
	}
	_ = exec.Command("systemctl", "--user", "start", "podman.socket").Run()
	_, err := os.Stat(sp)
	return err == nil
}

// warmCaches pre-populates the shared Go module and npm caches for the
// selected tests (see warmGoTasks and warmNodeTasks), so the parallel test
// containers neither race on concurrent go-mod downloads (the main cause of
// quick-profile flakiness) nor each pay a cold npm install. Warms run in
// parallel, bounded by the same job slots as the tests themselves.
func (r *Runner) warmCaches(ctx context.Context, testList []*tests.Test) {
	tasks := append(r.warmGoTasks(testList), r.warmNodeTasks(testList)...)
	if len(tasks) == 0 {
		return
	}

	workers := min(max(r.jobs, 1), len(tasks))
	var wg sync.WaitGroup
	for _, task := range tasks {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if ctx.Err() != nil {
				return
			}
			release, err := r.acquireSlot(ctx, task.ID)
			if err != nil {
				return
			}
			defer release()
			r.outputChan <- OutputLine{TestID: task.ID, Type: OutputStatus, Line: "pre-warming " + task.Name + "..."}
			exitCode, err := r.runOneOffContainer(ctx, task.Test, task.ID)
			if err != nil || exitCode != 0 {
				r.outputChan <- OutputLine{TestID: task.ID, Type: OutputStderr, Line: fmt.Sprintf("pre-warm failed (exit %d): %v; tests will proceed with a cold cache", exitCode, err)}
			} else {
				r.outputChan <- OutputLine{TestID: task.ID, Type: OutputStatus, Line: task.Name + " warmed"}
			}
		}()
		// No more warms than job slots: each goroutine holds one slot while
		// it runs, so a pool larger than the slot count would just pile up.
		if workers--; workers == 0 {
			// Wait for the first wave before spawning the rest.
			wg.Wait()
			workers = min(max(r.jobs, 1), len(tasks))
		}
	}
	wg.Wait()
}

type warmTask struct {
	ID   string
	Name string
	Test *tests.Test
}

// warmGoTasks returns one "go mod download" per Go module root needed by the
// selected tests.
func (r *Runner) warmGoTasks(testList []*tests.Test) []warmTask {
	seen := make(map[string]bool)
	var tasks []warmTask
	for _, t := range testList {
		if t.Container == "" || !strings.HasPrefix(t.Container, "golang:") {
			continue
		}
		root := r.findGoModuleRoot(t.WorkDir)
		if root == "" || seen[root] {
			continue
		}
		seen[root] = true
		tasks = append(tasks, warmTask{
			ID:   "_warm-go-" + strings.Trim(strings.ReplaceAll(root, "/", "-"), "-"),
			Name: "Go modules " + root,
			Test: &tests.Test{
				Container:   "golang:1.27-alpine",
				Command:     "go mod download",
				WorkDir:     root,
				Timeout:     5 * time.Minute,
				Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
				Description: "Pre-fetch Go modules for " + root,
			},
		})
	}
	return tasks
}

// warmNodeTasks installs npm dependencies once per workdir and runtime. It
// populates the shared node_modules and npm caches (see createContainer), so
// the tests' own installs turn into cheap no-op verifications instead of one
// cold install per test — or, for workdirs that had no cache at all, a full
// download every run.
func (r *Runner) warmNodeTasks(testList []*tests.Test) []warmTask {
	seen := make(map[string]bool)
	var tasks []warmTask
	for _, t := range testList {
		if !isNpmTest(t) {
			continue
		}
		for _, workDir := range r.npmWorkDirs(t.WorkDir) {
			slug := npmCacheSlug(t.Container, workDir)
			if seen[slug] {
				continue
			}
			if _, err := os.Stat(filepath.Join(r.hostWorkDir(workDir), "package.json")); err != nil {
				continue
			}
			seen[slug] = true
			tasks = append(tasks, warmTask{
				ID:   "_warm-npm-" + slug,
				Name: "npm " + workDir,
				Test: &tests.Test{
					Container:   t.Container,
					Command:     "npm install --no-audit --no-fund --no-save",
					WorkDir:     workDir,
					Timeout:     15 * time.Minute,
					Description: "Pre-install npm dependencies for " + workDir,
				},
			})
		}
	}
	return tasks
}

// isNpmTest reports whether t runs an npm script. A few tests run npm in an
// image that isn't a node:* one — the Playwright e2e test in particular — and
// they all still need the workdir's shared node_modules bound in.
func isNpmTest(t *tests.Test) bool {
	return strings.Contains(t.Command, "npm")
}

// npmWorkDirs includes every local package the workdir links with a `file:`
// dependency (shared/ui in practice). npm installs such a link as a symlink
// without the linked project's own dependencies, so tools that follow its
// source (tsc, vitest, vite) cannot resolve what it imports unless that
// project's node_modules is warmed and bound too.
func (r *Runner) npmWorkDirs(workDir string) []string {
	dirs := []string{workDir}
	data, err := os.ReadFile(filepath.Join(r.hostWorkDir(workDir), "package.json"))
	if err != nil {
		return dirs
	}
	var pkg struct {
		Dependencies    map[string]string `json:"dependencies"`
		DevDependencies map[string]string `json:"devDependencies"`
	}
	if json.Unmarshal(data, &pkg) != nil {
		return dirs
	}
	seen := map[string]bool{workDir: true}
	for _, deps := range []map[string]string{pkg.Dependencies, pkg.DevDependencies} {
		for _, ref := range deps {
			if !strings.HasPrefix(ref, "file:") {
				continue
			}
			linked := filepath.Clean(filepath.Join(workDir, strings.TrimPrefix(ref, "file:")))
			if !seen[linked] {
				seen[linked] = true
				dirs = append(dirs, linked)
			}
		}
	}
	return dirs
}

// Playwright is glibc-based, so native npm modules need a separate install
// from the Alpine node images even when they share the same package lock.
func npmCacheSlug(container, workDir string) string {
	slug := strings.ReplaceAll(strings.Trim(strings.TrimPrefix(workDir, "/repo"), "/"), "/", "-")
	if strings.HasPrefix(container, "mcr.microsoft.com/playwright:") {
		return slug + "-glibc"
	}
	return slug
}

// hostWorkDir maps an in-container workdir under /repo to the host path.
func (r *Runner) hostWorkDir(inContainerWorkDir string) string {
	return hostWorkDir(r.repoPath, inContainerWorkDir)
}

// findGoModuleRoot maps an in-container work dir to the nearest go.mod
// directory on the host side.
func (r *Runner) findGoModuleRoot(inContainerWorkDir string) string {
	if !strings.HasPrefix(inContainerWorkDir, "/repo") {
		return ""
	}
	rel := strings.TrimPrefix(inContainerWorkDir, "/repo")
	dir := filepath.Join(r.repoPath, rel)
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			// Map back to container path
			rel2, _ := filepath.Rel(r.repoPath, dir)
			return filepath.Join("/repo", rel2)
		}
		parent := filepath.Dir(dir)
		if parent == dir || parent == r.repoPath {
			break
		}
		dir = parent
	}
	return ""
}

// runOneOffContainer creates, starts, waits for, and cleans up a single
// container. It returns the exit code and any runner-level error. Logs are
// streamed to the output channel under the given testID.
func (r *Runner) runOneOffContainer(ctx context.Context, t *tests.Test, testID string) (int, error) {
	if err := r.pullImageIfNeeded(ctx, t.Container); err != nil {
		return -1, fmt.Errorf("pull image: %w", err)
	}

	containerID, err := r.createContainer(ctx, t, 0)
	if err != nil {
		return -1, fmt.Errorf("create container: %w", err)
	}
	defer r.cleanupContainer(ctx, containerID)

	if err := r.cli.ContainerStart(ctx, containerID, container.StartOptions{}); err != nil {
		return -1, fmt.Errorf("start container: %w", err)
	}

	logDone := make(chan struct{})
	go r.streamOutput(ctx, containerID, testID, logDone)

	waitCh, errCh := r.cli.ContainerWait(ctx, containerID, container.WaitConditionNotRunning)
	var timeout time.Duration
	if t.Timeout > 0 {
		timeout = t.Timeout
	} else {
		timeout = 5 * time.Minute
	}

	select {
	case wait := <-waitCh:
		<-logDone
		exitCode := 0
		if wait.StatusCode != 0 {
			exitCode = int(wait.StatusCode)
		}
		if wait.Error != nil {
			return exitCode, fmt.Errorf("container wait error: %s", wait.Error.Message)
		}
		return exitCode, nil
	case err := <-errCh:
		<-logDone
		return -1, fmt.Errorf("container wait failed: %w", err)
	case <-time.After(timeout):
		r.cli.ContainerStop(ctx, containerID, container.StopOptions{Timeout: intPtr(1)})
		<-logDone
		return -1, fmt.Errorf("timed out after %s", timeout)
	case <-ctx.Done():
		r.cli.ContainerStop(ctx, containerID, container.StopOptions{Timeout: intPtr(1)})
		<-logDone
		return -1, ctx.Err()
	}
}

// socketPathFromHost extracts the filesystem path from a DOCKER_HOST URI
// like "unix:///run/podman/podman.sock".
func socketPathFromHost(host string) string {
	for _, prefix := range []string{"unix://", "npipe://"} {
		if strings.HasPrefix(host, prefix) {
			return strings.TrimPrefix(host, prefix)
		}
	}
	return host
}

func findRepoRoot() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}

	dir := cwd
	for {
		if _, err := os.Stat(filepath.Join(dir, "sol", "server")); err == nil {
			if _, err := os.Stat(filepath.Join(dir, "sol", "connect")); err == nil {
				return dir, nil
			}
		}

		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("could not find repo root (looked for sol/server/ and sol/connect/ dirs)")
		}
		dir = parent
	}
}

type StreamManager struct {
	mu      sync.RWMutex
	outputs map[string]*strings.Builder
}

func NewStreamManager() *StreamManager {
	return &StreamManager{
		outputs: make(map[string]*strings.Builder),
	}
}

func (sm *StreamManager) Clear() {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	sm.outputs = make(map[string]*strings.Builder)
}

func (sm *StreamManager) AddLine(testID, line string) {
	sm.mu.Lock()
	defer sm.mu.Unlock()

	if sm.outputs[testID] == nil {
		sm.outputs[testID] = &strings.Builder{}
	}
	sm.outputs[testID].WriteString(line + "\n")
}

func (sm *StreamManager) GetOutput(testID string) string {
	sm.mu.RLock()
	defer sm.mu.RUnlock()

	if sb, ok := sm.outputs[testID]; ok {
		return sb.String()
	}
	return ""
}
