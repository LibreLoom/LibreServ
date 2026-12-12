package app

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/engine"
)

// Cut logs live beside the resumable cut state, outside the checkout:
// ~/.cache/libreserv-release/logs (XDG_CACHE_HOME respected). A cut writes
// every event it emits there, including the full scoped ./ci gate output, so
// a failure can be read afterwards without repeating the run.
var ansiEscape = regexp.MustCompile("\x1b\\[[0-9;?]*[ -/]*[@-~]")

type cutLog struct {
	f      *os.File
	path   string
	start  time.Time
	closed bool
}

// openCutLog creates the per-run log. The cache is already required for cut
// state and build output, so an unwritable log location fails before preflight
// instead of leaving a failed run with nothing to read afterwards.
func (a *App) openCutLog(req CutRequest) (*cutLog, error) {
	if a.cfg.CacheDir == "" {
		return nil, fmt.Errorf("no cache directory for the cut log")
	}
	dir := filepath.Join(a.cfg.CacheDir, "logs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("cut log directory %s: %w", dir, err)
	}
	now := a.cfg.Now()
	name := fmt.Sprintf("cut-%s-%s-*.log", safeLogName(req.Unit), now.Format("20060102-150405"))
	f, err := os.CreateTemp(dir, name)
	if err != nil {
		return nil, fmt.Errorf("cut log in %s: %w", dir, err)
	}
	l := &cutLog{f: f, path: f.Name(), start: now}
	l.writef("LibreServ release cut")
	l.writef("started: %s", l.start.Format(time.RFC3339))
	l.writef("repository: %s", a.cfg.Repo)
	l.writef("unit: %s", req.Unit)
	l.writef("channel: %s", req.Channel)
	l.writef("request: version=%q bump=%q resume=%t dry=%t rebuild=%t skip-tests=%t jobs=%d heavy-jobs=%d",
		req.Version, req.Bump, req.Resume, req.Dry, req.Rebuild, req.SkipTests, req.Jobs, req.HeavyJobs)
	l.writef("")
	return l, nil
}

// Event appends one scrubbed app event.
func (l *cutLog) Event(ev Event) {
	if l == nil || l.closed {
		return
	}
	ts := ev.Time
	if ts.IsZero() {
		ts = time.Now()
	}
	stamp := ts.Format("2006-01-02T15:04:05.000")
	switch ev.Kind {
	case EventNote:
		l.writef("%s note %s", stamp, ev.Message)
	case EventCut:
		switch ev.Phase {
		case PhaseStart:
			l.writef("%s cut  %s ...", stamp, ev.Step)
		case PhaseDone:
			l.writef("%s cut  %s done", stamp, ev.Step)
		case PhaseSkipped:
			l.writef("%s cut  %s done earlier", stamp, ev.Step)
		case PhaseFailed:
			l.writef("%s cut  %s failed: %v", stamp, ev.Step, ev.Err)
		default:
			l.writef("%s cut  %s %s", stamp, ev.Step, ev.Phase)
		}
	case EventBuild:
		b := ev.Build
		switch b.Type {
		case engine.EventStarted:
			l.writef("%s build %s started", stamp, b.Job)
		case engine.EventLog:
			l.writef("%s %s %s", stamp, b.Job, b.Line)
		case engine.EventFinished:
			if b.Err != nil {
				l.writef("%s build %s %s: %v", stamp, b.Job, b.Status, b.Err)
			} else {
				l.writef("%s build %s %s in %s", stamp, b.Job, b.Status, b.Elapsed.Round(time.Millisecond))
			}
		}
	case EventPlan:
		for _, j := range ev.Plan {
			l.writef("%s plan %s %s", stamp, j.ID, j.Title)
		}
	}
}

// Finish records the outcome and closes the file. The error is written before
// Cut wraps it with the log path, so the file keeps the plain failure text.
func (l *cutLog) Finish(res *CutResult, err error) {
	if l == nil || l.closed {
		return
	}
	elapsed := time.Since(l.start).Round(time.Second)
	if err != nil {
		l.writef("")
		l.writef("FAILED after %s: %v", elapsed, err)
	} else if res != nil {
		l.writef("")
		l.writef("finished after %s: %s %s on %s, commit %s, tag %s", elapsed, res.Unit, res.Version, res.Channel, res.SHA, res.Tag)
	} else {
		l.writef("")
		l.writef("finished after %s", elapsed)
	}
	l.closed = true
	l.f.Close()
}

func (l *cutLog) writef(format string, args ...any) {
	if l == nil || l.closed {
		return
	}
	line := fmt.Sprintf(format, args...)
	line = ansiEscape.ReplaceAllString(line, "")
	// Split embedded newlines so a multi-line build message stays readable in
	// the file without one enormous record.
	for _, part := range strings.Split(line, "\n") {
		fmt.Fprintln(l.f, strings.TrimSuffix(part, "\r"))
	}
}

// safeLogName keeps a unit name usable in a file name without letting it
// escape the log directory.
func safeLogName(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '_', r == '-':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), ".-")
	if out == "" {
		out = "cut"
	}
	if len(out) > 48 {
		out = out[:48]
	}
	return out
}
