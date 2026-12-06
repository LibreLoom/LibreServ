package tests

import (
	"fmt"
	"strings"
	"time"
)

var DefaultRegistry = &Registry{
	tests: make(map[string]*Test),
}

type Registry struct {
	tests map[string]*Test
	order []string
}

func (r *Registry) Add(t *Test) {
	validateTest(t)
	r.tests[t.ID] = t
	r.order = append(r.order, t.ID)
}

// validateTest enforces the host-execution contract: a test runs on the host
// only when it names the constraint that keeps it out of a container, and a
// containerized test must not carry a stale NeedsHost reason. A panic at init
// is deliberate — a wrong Container value would otherwise surface as a test
// quietly running outside its container, which is what this guards against.
func validateTest(t *Test) {
	if t.Container == ContainerHost {
		if strings.TrimSpace(t.NeedsHost) == "" {
			panic(fmt.Sprintf(
				"test %q runs on the host (Container: %q) but sets no NeedsHost reason; "+
					"containerize it, or record the constraint that prevents it",
				t.ID, ContainerHost))
		}
		return
	}
	if t.NeedsHost != "" {
		panic(fmt.Sprintf(
			"test %q sets NeedsHost but runs in container %q; drop the reason or the container",
			t.ID, t.Container))
	}
}

func (r *Registry) List() []*Test {
	result := make([]*Test, 0, len(r.tests))
	for _, id := range r.order {
		result = append(result, r.tests[id])
	}
	return result
}

func (r *Registry) GetByIDs(ids []string) []*Test {
	result := make([]*Test, 0, len(ids))
	for _, id := range ids {
		if t, ok := r.tests[id]; ok {
			result = append(result, t)
		}
	}
	return result
}

func init() {
	addGoTests()
	addFrontendTests()
	addSharedUIRecoveryTests()
	addConnectWebTests()
	addFuzzTests()
	addSecurityTests()
	addIntegrationTests()
	addLunaTests()
	addReleaseTests()
	addReleaseSlowTest()
}

func addGoTests() {
	DefaultRegistry.Add(&Test{
		ID:          "go-fmt",
		Name:        "Go Format Check",
		Description: "Check that all Go files are properly formatted with gofmt",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "find . -name '*.go' -not -path './.cache/*' -not -path './vendor/*' -not -path './bin/*' -not -path '*/.git/*' | xargs gofmt -l | grep -q . && echo 'Files need formatting:' && find . -name '*.go' -not -path './.cache/*' -not -path './vendor/*' -not -path './bin/*' -not -path '*/.git/*' | xargs gofmt -l && exit 1 || echo 'All files formatted'",
		WorkDir:     "/repo/sol/server/backend",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOTOOLCHAIN=auto"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "go-vet",
		Name:        "Go Vet",
		Description: "Run go vet to detect suspicious constructs",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "go vet ./...",
		WorkDir:     "/repo/sol/server/backend",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache"},
	})

	// go-test also writes coverage.out / coverage.html (same run, one extra
	// flag): the separate coverage test re-ran the whole suite for the report.
	DefaultRegistry.Add(&Test{
		ID:          "go-test",
		Name:        "Go Unit Tests",
		Description: "Run all Go unit tests and write coverage.out / coverage.html",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "apk add gcc musl-dev bash && CGO_ENABLED=1 go test -v -covermode=atomic -coverprofile=coverage.out ./... && go tool cover -func=coverage.out | tail -n 15 && go tool cover -html=coverage.out -o coverage.html",
		WorkDir:     "/repo/sol/server/backend",
		Timeout:     15 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "go-race",
		Name:        "Race Detection",
		Description: "Run tests with race detector enabled",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "apk add gcc musl-dev && CGO_ENABLED=1 go test -race -v ./internal/api/middleware/... ./internal/auth/... ./internal/jobqueue/...",
		WorkDir:     "/repo/sol/server/backend",
		Timeout:     20 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GORACE=halt_on_error=1"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "go-build",
		Name:        "Go Build",
		Description: "Verify that the Go code compiles successfully",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "apk add make && make build",
		WorkDir:     "/repo/sol/server/backend",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "go-rollback-test",
		Name:        "Platform Rollback Tests",
		Description: "Test automatic rollback from failed platform updates",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "apk add gcc musl-dev && CGO_ENABLED=1 go test -v -run 'TestVerifyAndUpdate|TestUpdateState|TestCheckHealth' ./internal/system/...",
		WorkDir:     "/repo/sol/server/backend",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-fmt",
		Name:        "Connect Go Format Check",
		Description: "Check that Connect Go files are properly formatted",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "UNFMT=$(gofmt -l $(find . -name '*.go' | grep -v vendor)); test -z \"$UNFMT\" || (echo 'Files need formatting:' && echo \"$UNFMT\" && exit 1)",
		WorkDir:     "/repo/sol/connect",
		Timeout:     1 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-vet",
		Name:        "Connect Go Vet",
		Description: "Run go vet on Connect code",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "go vet ./...",
		WorkDir:     "/repo/sol/connect",
		Timeout:     3 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-test",
		Name:        "Connect Unit Tests",
		Description: "Run all Connect Go unit tests",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "apk add gcc musl-dev && CGO_ENABLED=1 go test -v ./...",
		WorkDir:     "/repo/sol/connect",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-build",
		Name:        "Connect Build",
		Description: "Verify that Connect compiles successfully",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "go build ./...",
		WorkDir:     "/repo/sol/connect",
		Timeout:     3 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-fmt",
		Name:        "Luna Connect Go Format Check",
		Description: "Check that Luna Connect Go files are properly formatted",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "UNFMT=$(gofmt -l $(find . -name '*.go' | grep -v vendor)); test -z \"$UNFMT\" || (echo 'Files need formatting:' && echo \"$UNFMT\" && exit 1)",
		WorkDir:     "/repo/luna/connect",
		Timeout:     1 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-vet",
		Name:        "Luna Connect Go Vet",
		Description: "Run go vet on Luna Connect code",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "go vet ./...",
		WorkDir:     "/repo/luna/connect",
		Timeout:     3 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-test",
		Name:        "Luna Connect Unit Tests",
		Description: "Run all Luna Connect Go unit tests",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "go test -v ./...",
		WorkDir:     "/repo/luna/connect",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-build",
		Name:        "Luna Connect Build",
		Description: "Verify that Luna Connect compiles successfully",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "go build ./...",
		WorkDir:     "/repo/luna/connect",
		Timeout:     3 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache"},
	})
}

func addFrontendTests() {
	DefaultRegistry.Add(&Test{
		ID:          "frontend-lint",
		Name:        "ESLint",
		Description: "Run ESLint on frontend code",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		// --cache turns a repeat lint from ~43s into ~1s (measured); the file
		// lives in the runner's shared /cache mount so it survives runs.
		Command: "npm run lint -- --cache --cache-location /cache/eslint/frontend-lint.cache",
		WorkDir: "/repo/sol/server/frontend",
		Timeout: 10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "frontend-test",
		Name:        "Frontend Unit Tests",
		Description: "Run Vitest unit tests for frontend components and hooks",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm test",
		WorkDir:     "/repo/sol/server/frontend",
		Timeout:     10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "frontend-build",
		Name:        "Frontend Build",
		Description: "Build the frontend application",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run build",
		WorkDir:     "/repo/sol/server/frontend",
		Timeout:     15 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "frontend-colors",
		Name:        "Color Scan",
		Description: "Scan for hardcoded colors that should use CSS variables",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run scan:colors",
		WorkDir:     "/repo/sol/server/frontend",
		Timeout:     10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "frontend-typecheck",
		Name:        "Frontend TypeScript Check",
		Description: "Run tsc --noEmit to validate types across JSX files",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run typecheck -- --incremental --tsBuildInfoFile /cache/tsc/frontend-typecheck.tsbuildinfo",
		WorkDir:     "/repo/sol/server/frontend",
		Timeout:     10 * time.Minute,
	})
}

func addConnectWebTests() {
	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-web-lint",
		Name:        "Luna Connect Web ESLint",
		Description: "Run ESLint on the Luna Connect web frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		// --cache turns a repeat lint from ~43s into ~1s (measured); the file
		// lives in the runner's shared /cache mount so it survives runs.
		Command: "npm run lint -- --cache --cache-location /cache/eslint/luna-connect-web-lint.cache",
		WorkDir: "/repo/luna/connect/web",
		Timeout: 10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-web-recovery-login-test",
		Name:        "Luna Web Recovery and Login Unit Tests",
		Description: "Run the password recovery and login page unit tests",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		// No npm install: warmCaches already provides this workdir's shared
		// node_modules (runner.go binds .cache/npm/<slug>/node_modules over
		// it). Installing here raced the lint, typecheck and colour tests on
		// that same shared dir — `npm ci` deletes node_modules first, so the
		// others died with "eslint: not found" / "tsc: not found" instead of
		// checking anything.
		Command: "npm test -- --run src/pages/RecoveryWizardPage.test.jsx src/pages/LoginPage.test.jsx",
		WorkDir: "/repo/luna/web",
		Timeout: 10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-web-colors",
		Name:        "Luna Web Color Scan",
		Description: "Scan Luna web pages for hardcoded colors and surface mismatches",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		// No npm install: both scan scripts import only node: builtins, and
		// warmCaches already provides this workdir's shared node_modules
		// (runner.go binds .cache/npm/<slug>/node_modules over it). Installing
		// here raced the other /repo/luna/web test on that same shared dir —
		// `npm ci` deletes node_modules first, so the loser died with
		// ENOTEMPTY/ENOENT instead of scanning.
		Command: "node ../../shared/ui/scripts/scan-hardcoded-colors.js src/pages && node ../../shared/ui/scripts/scan-surfaces.js src/pages",
		WorkDir: "/repo/luna/web",
		Timeout: 10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-web-motion",
		Name:        "Luna Web Motion Scan",
		Description: "Scan Luna web for legacy motion tokens outside the M3 recipes",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "node ../../shared/ui/scripts/scan-motion.js src ../../shared/ui/components ../../shared/ui/hooks ../../shared/ui/lib ../../shared/ui/utils",
		WorkDir:     "/repo/luna/web",
		Timeout:     10 * time.Minute,
	})

	// Luna web is the largest web app in the repo and had no lint or typecheck in
	// CI at all: only its colour scan and two test files ran. Both are fast
	// (24s and 15s) and both currently pass.
	DefaultRegistry.Add(&Test{
		ID:          "luna-web-lint",
		Name:        "Luna Web ESLint",
		Description: "Lint the Luna web frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		// --cache turns a repeat lint from ~43s into ~1s (measured); the file
		// lives in the runner's shared /cache mount so it survives runs.
		Command: "npm run lint -- --cache --cache-location /cache/eslint/luna-web-lint.cache",
		WorkDir: "/repo/luna/web",
		Timeout: 10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-web-typecheck",
		Name:        "Luna Web TypeScript Check",
		Description: "Typecheck the Luna web frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run typecheck -- --incremental --tsBuildInfoFile /cache/tsc/luna-web-typecheck.tsbuildinfo",
		WorkDir:     "/repo/luna/web",
		Timeout:     10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-web-e2e",
		Name:        "Luna Recovery Browser E2E",
		Description: "Exercise recovery file creation and downloads in Chromium",
		Type:        TestTypeUnit,
		Container:   "mcr.microsoft.com/playwright:v1.64.1-noble",
		// No npm install, for the same reason as the recovery-login test above:
		// warmCaches provides the shared node_modules, and `npm ci` here would
		// delete it under the lint/typecheck/colour runs sharing that dir.
		Command: "npm run test:e2e:recovery",
		WorkDir: "/repo/luna/web",
		Timeout: 10 * time.Minute,
		Env:     []string{"PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-web-test",
		Name:        "Luna Connect Web Unit Tests",
		Description: "Run Vitest unit tests for the Luna Connect web frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm test",
		WorkDir:     "/repo/luna/connect/web",
		// 1m35s idle; 9m31s when release builds share the box. 10 minutes was
		// 29 seconds from killing that run, so give a loaded suite room.
		Timeout: 20 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-web-build",
		Name:        "Luna Connect Web Build",
		Description: "Build the Luna Connect web frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run build",
		WorkDir:     "/repo/luna/connect/web",
		Timeout:     15 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-web-colors",
		Name:        "Luna Connect Web Color Scan",
		Description: "Scan Luna Connect web for hardcoded colors that should use CSS variables",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run scan:colors",
		WorkDir:     "/repo/luna/connect/web",
		Timeout:     10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-web-typecheck",
		Name:        "Luna Connect Web Typecheck",
		Description: "Type-check the Luna Connect web frontend (JSDoc via tsc)",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run typecheck -- --incremental --tsBuildInfoFile /cache/tsc/luna-connect-web-typecheck.tsbuildinfo",
		WorkDir:     "/repo/luna/connect/web",
		Timeout:     10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-quick-start-check",
		Name:        "Luna Quick-start Print Layout",
		Description: "Lint, type-check and build the printable quick-start page",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run lint && npm run typecheck && npm run build",
		WorkDir:     "/repo/luna/quick-start",
		Timeout:     10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-web-admin-lint",
		Name:        "Connect Admin Web ESLint",
		Description: "Run ESLint on the Connect admin frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		// --cache turns a repeat lint from ~43s into ~1s (measured); the file
		// lives in the runner's shared /cache mount so it survives runs.
		Command: "npm run lint -- --cache --cache-location /cache/eslint/connect-web-admin-lint.cache",
		WorkDir: "/repo/sol/connect/web/admin",
		Timeout: 10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-web-admin-typecheck",
		Name:        "Connect Admin Web TypeScript Check",
		Description: "Run tsc --noEmit on the Connect admin frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run typecheck -- --incremental --tsBuildInfoFile /cache/tsc/connect-web-admin-typecheck.tsbuildinfo",
		WorkDir:     "/repo/sol/connect/web/admin",
		Timeout:     10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-web-admin-build",
		Name:        "Connect Admin Web Build",
		Description: "Build the Connect admin frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run build",
		WorkDir:     "/repo/sol/connect/web/admin",
		Timeout:     15 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-web-customer-lint",
		Name:        "Connect Customer Web ESLint",
		Description: "Run ESLint on the Connect customer frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		// --cache turns a repeat lint from ~43s into ~1s (measured); the file
		// lives in the runner's shared /cache mount so it survives runs.
		Command: "npm run lint -- --cache --cache-location /cache/eslint/connect-web-customer-lint.cache",
		WorkDir: "/repo/sol/connect/web/customer",
		Timeout: 10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-web-customer-typecheck",
		Name:        "Connect Customer Web TypeScript Check",
		Description: "Run tsc --noEmit on the Connect customer frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run typecheck -- --incremental --tsBuildInfoFile /cache/tsc/connect-web-customer-typecheck.tsbuildinfo",
		WorkDir:     "/repo/sol/connect/web/customer",
		Timeout:     10 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-web-customer-build",
		Name:        "Connect Customer Web Build",
		Description: "Build the Connect customer frontend",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		Command:     "npm run build",
		WorkDir:     "/repo/sol/connect/web/customer",
		Timeout:     15 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID: "connect-deploy-test", Name: "Connect deployment tests",
		Description: "Shared Connect feed, signature, download and staging checks",
		Type:        TestTypeUnit, Container: "golang:1.27-alpine",
		Command: "apk add --no-cache bash curl jq minisign python3 && bash test.sh",
		WorkDir: "/repo/infra/connect-deploy", Timeout: 5 * time.Minute,
	})

	DefaultRegistry.Add(&Test{
		ID:          "luna-connect-deploy-test",
		Name:        "Luna Connect Deploy Script Tests",
		Description: "Unit tests for luna/connect deploy.sh ref resolution (no root required)",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		// Needs only git and bash: it makes a throwaway repo under $TMPDIR.
		Command: "apk add --no-cache git bash && bash deploy/deploy_test.sh",
		WorkDir: "/repo/luna/connect",
		Timeout: 5 * time.Minute,
	})
}

func addSharedUIRecoveryTests() {
	DefaultRegistry.Add(&Test{
		ID:          "luna-shared-ui-recovery-test",
		Name:        "Luna Shared Recovery UI Helper Tests",
		Description: "Test shared password byte counting and browser contrast calculations used by recovery",
		Type:        TestTypeUnit,
		Container:   "node:26-alpine",
		// No npm install: warmCaches provides this workdir's shared
		// node_modules. `npm ci` here deleted it under the luna/web tests that
		// bind the same cache dir.
		Command: "npm test -- lib/passwordPolicy.test.js lib/colorContrast.test.js",
		WorkDir: "/repo/shared/ui",
		Timeout: 10 * time.Minute,
	})
}

func addFuzzTests() {
	fuzzTests := []struct {
		id     string
		name   string
		pkg    string
		fuzzFn string
	}{
		{"fuzz-compose-unmarshal", "Fuzz: Compose Unmarshal", "internal/podman", "FuzzComposeUnmarshal"},
		{"fuzz-compose-marshal", "Fuzz: Compose Marshal", "internal/podman", "FuzzComposeMarshal"},
		{"fuzz-apps-definition", "Fuzz: App Definition Parsing", "internal/apps", "FuzzAppDefinitionUnmarshal"},
		{"fuzz-apps-script", "Fuzz: Script Action Parsing", "internal/apps", "FuzzScriptActionUnmarshal"},
		{"fuzz-network-caddyfile", "Fuzz: Caddyfile Template", "internal/network", "FuzzCaddyfileTemplate"},
		{"fuzz-network-route", "Fuzz: Route Domain Parsing", "internal/network", "FuzzRouteViewDomain"},
		{"fuzz-network-backend", "Fuzz: Backend URL Parsing", "internal/network", "FuzzBackendURL"},
		{"fuzz-config-main", "Fuzz: Config Unmarshal", "internal/config", "FuzzConfigUnmarshal"},
		{"fuzz-config-smtp", "Fuzz: SMTP Config Parsing", "internal/config", "FuzzSMTPConfigUnmarshal"},
		{"fuzz-config-runtime", "Fuzz: Runtime Config Parsing", "internal/config", "FuzzRuntimeConfigUnmarshal"},
		{"fuzz-config-caddy", "Fuzz: Caddy Config Parsing", "internal/config", "FuzzCaddyConfigUnmarshal"},
		{"fuzz-config-acme", "Fuzz: ACME Config Parsing", "internal/config", "FuzzExternalACMEConfigUnmarshal"},
	}

	for _, ft := range fuzzTests {
		DefaultRegistry.Add(&Test{
			ID:          ft.id,
			Name:        ft.name,
			Description: fmt.Sprintf("Fuzz %s for edge cases and panics", ft.fuzzFn),
			Type:        TestTypeFuzz,
			Container:   "golang:1.27-alpine",
			Command:     fmt.Sprintf(`go test -fuzz=%s -fuzztime=${FUZZ_DURATION:-5m} -run=^$ ./%s`, ft.fuzzFn, ft.pkg),
			WorkDir:     "/repo/sol/server/backend",
			Timeout:     15 * time.Minute,
			Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
			FuzzPackage: ft.pkg,
		})
	}
}

func addSecurityTests() {
	DefaultRegistry.Add(&Test{
		ID:          "govulncheck",
		Name:        "Vulnerability Check",
		Description: "Check for known vulnerabilities in dependencies",
		Type:        TestTypeSecurity,
		Container:   "golang:1.27-alpine",
		Command:     "go install golang.org/x/vuln/cmd/govulncheck@latest && chmod +x govulncheck-with-exemptions.sh && ./govulncheck-with-exemptions.sh ./...",
		WorkDir:     "/repo/sol/server/backend",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "gosec",
		Name:        "Security Scanner (gosec)",
		Description: "Scan code for security problems",
		Type:        TestTypeSecurity,
		Container:   "golang:1.27-alpine",
		Command:     "GOSEC=$(mktemp -d) && (cd $GOSEC && go mod init gosec-build >/dev/null 2>&1 && CGO_ENABLED=0 go get github.com/securego/gosec/v2/cmd/gosec@latest golang.org/x/tools@latest >/dev/null 2>&1 && CGO_ENABLED=0 go build -o $GOSEC/gosec github.com/securego/gosec/v2/cmd/gosec) && $GOSEC/gosec -severity high -confidence high -exclude G104,G101,G702,G703,G704 ./internal/... ./cmd/... 2>&1",
		WorkDir:     "/repo/sol/server/backend",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "staticcheck",
		Name:        "Static Analysis",
		Description: "Run staticcheck for code quality issues",
		Type:        TestTypeSecurity,
		Container:   "golang:1.27-alpine",
		Command:     "CGO_ENABLED=0 go install honnef.co/go/tools/cmd/staticcheck@latest && $(go env GOPATH)/bin/staticcheck -checks all,-ST1*,-ST1000 ./internal/... ./cmd/...",
		WorkDir:     "/repo/sol/server/backend",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-gosec",
		Name:        "Connect Security Scanner",
		Description: "Scan Connect code for security problems",
		Type:        TestTypeSecurity,
		Container:   "golang:1.27-alpine",
		Command:     "GOSEC=$(mktemp -d) && (cd $GOSEC && go mod init gosec-build >/dev/null 2>&1 && CGO_ENABLED=0 go get github.com/securego/gosec/v2/cmd/gosec@latest golang.org/x/tools@latest >/dev/null 2>&1 && CGO_ENABLED=0 go build -o $GOSEC/gosec github.com/securego/gosec/v2/cmd/gosec) && $GOSEC/gosec -severity high -confidence high ./internal/... ./cmd/...",
		WorkDir:     "/repo/sol/connect",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "connect-staticcheck",
		Name:        "Connect Static Analysis",
		Description: "Run staticcheck on Connect code",
		Type:        TestTypeSecurity,
		Container:   "golang:1.27-alpine",
		Command:     "CGO_ENABLED=0 go install honnef.co/go/tools/cmd/staticcheck@latest && $(go env GOPATH)/bin/staticcheck -checks all,-ST1*,-ST1000 ./internal/... ./cmd/...",
		WorkDir:     "/repo/sol/connect",
		Timeout:     5 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto"},
	})
}

func addIntegrationTests() {
	DefaultRegistry.Add(&Test{
		ID:          "podman-build",
		Name:        "Podman Build",
		Description: "Build the container image with podman (runs on host)",
		Type:        TestTypeIntegration,
		Container:   ContainerHost,
		NeedsHost:   "SELinux blocks mounting the podman socket into a container, so the build must drive the host's podman",
		// Do not raise nofile above the host hard limit — crun setrlimit fails
		// with EPERM on restricted environments (e.g. Cloud Agent VMs at 524288).
		Command: "podman build -t sol:test -f sol/Dockerfile .",
		WorkDir: "/repo",
		Timeout: 20 * time.Minute,
	})
}

// The release tool's own tests live in infra/ci-source. The container run covers
// everything that needs no podman; the host run adds the integration tests that
// start real containers (a few minutes of builds), which is why it runs on the
// host: it needs the host's podman and Go.
func addReleaseTests() {
	DefaultRegistry.Add(&Test{
		ID:          "release-test",
		Name:        "Release Tool Tests",
		Description: "Release and ci tool unit tests (no podman)",
		Type:        TestTypeUnit,
		Container:   "golang:1.27-alpine",
		Command:     "apk add git bash && go test -short ./...",
		WorkDir:     "/repo/infra/ci-source",
		Timeout:     15 * time.Minute,
		Env:         []string{"GOCACHE=/cache/gocache", "GOMODCACHE=/cache/gomodcache", "GOTOOLCHAIN=auto", "LIBRESERV_RELEASE_NO_PODMAN_TESTS=1"},
	})

	DefaultRegistry.Add(&Test{
		ID:          "release-integration",
		Name:        "Release Tool Integration",
		Description: "Release tool tests that build real containers with podman (runs on host)",
		Type:        TestTypeIntegration,
		Container:   ContainerHost,
		NeedsHost:   "starts real containers with the host's podman (same SELinux socket constraint as podman-build)",
		Command:     "go test -v -count=1 -timeout 45m ./internal/release/...",
		WorkDir:     "/repo/infra/ci-source",
		Timeout:     45 * time.Minute,
	})
}

// release-slow is the multi-minute builds the release tool's tests skip unless
// asked (Flatpak, Windows installer, APK, Luna OS and installer).
func addReleaseSlowTest() {
	DefaultRegistry.Add(&Test{
		ID:          "release-slow",
		Name:        "Release Tool Slow Builds",
		Description: "Release tool multi-minute builds: Flatpak, Windows, APK, Luna OS and installer (runs on host)",
		Type:        TestTypeIntegration,
		Container:   ContainerHost,
		NeedsHost:   "builds Flatpak, Windows, APK and Luna OS images with the host's podman",
		// Slow tests share some build dependencies with release-integration and
		// run beside it: -p 1 keeps the go packages (which both build the Luna web
		// bundle through the same named podman volumes) from racing each
		// other, and the volume prefix keeps the whole set away from
		// release-integration's — two npm ci/vite pairs on one node_modules
		// volume corrupt it (ENOTEMPTY, gutted trees behind a matching stamp).
		Command: "LIBRESERV_RELEASE_VOLUME_PREFIX=libreserv-release-slow- LIBRESERV_RELEASE_SLOW_TESTS=1 go test -v -count=1 -p 1 -timeout 120m -run '^(TestBuildLunaOSAndInstaller|TestIntegrationAPK|TestIntegrationAPKSigned|TestIntegrationFlatpak|TestIntegrationWindows|TestLunadVersionChangeRebuilds)$' ./internal/release/app ./internal/release/parts",
		WorkDir: "/repo/infra/ci-source",
		Timeout: 150 * time.Minute,
	})
}

// lunaTmpfs keeps lunad's temp files in RAM: its tests write ~2.7 GB across a
// million writes and delete it all, which on the container's disk-backed /tmp
// took 450s instead of 46s. 3g is a cap, not a reservation.
var lunaTmpfs = map[string]string{"/tmp": "rw,mode=1777,size=3g"}

func addLunaTests() {
	DefaultRegistry.Add(&Test{
		ID:          "luna-ci",
		Name:        "Luna CI",
		Description: "Run luna/ci.sh (fmt, clippy, tests, web, desktop, mobile)",
		Type:        TestTypeUnit,
		// Built from infra/ci-source/images/luna-ci/Containerfile: Rust 1.99 +
		// musl, Node, the Android SDK and GTK 4.14. Running in a container keeps
		// the script's writes (web/testing/results.json, the lunad contract
		// fixtures) out of the host working tree.
		Container: LocalImagePrefix + "luna-ci",
		Command:   "./luna/ci.sh",
		WorkDir:   "/repo",
		Tmpfs:     lunaTmpfs,
		// Under the gentle .ci.conf limits, cargo test alone takes about 27 minutes.
		Timeout: 90 * time.Minute,
		Env: []string{
			// The caches ci.sh expects to be writable; the runner mounts /cache.
			"CARGO_HOME=/cache/cargo-home",
			"GRADLE_USER_HOME=/cache/gradle",
			"ANDROID_USER_HOME=/cache/android",
			"npm_config_cache=/cache/npm",
			"LUNA_CONTRACT_RECORD=1",
		},
	})
	for _, scope := range []struct{ id, title, arg string }{
		{"luna-os-ci", "Luna OS checks", "os"},
		{"luna-desktop-ci", "Luna Desktop checks", "desktop"},
		{"luna-android-ci", "Luna Android checks", "android"},
	} {
		DefaultRegistry.Add(&Test{
			ID: scope.id, Name: scope.title, Description: "Scoped product checks through luna/ci.sh " + scope.arg,
			Type: TestTypeUnit, Container: LocalImagePrefix + "luna-ci",
			Command: "./luna/ci.sh " + scope.arg, WorkDir: "/repo", Tmpfs: lunaTmpfs,
			Timeout: 90 * time.Minute,
			Env:     []string{"CARGO_HOME=/cache/cargo-home", "GRADLE_USER_HOME=/cache/gradle", "ANDROID_USER_HOME=/cache/android", "npm_config_cache=/cache/npm", "LUNA_CONTRACT_RECORD=1"},
		})
	}
	DefaultRegistry.Add(&Test{
		ID:          "luna-pq-guardrails",
		Name:        "Luna post-quantum guardrails",
		Description: "Fail if ring, minisign or a 12-word phrase path returns to Luna",
		Type:        TestTypeUnit,
		Container:   LocalImagePrefix + "luna-ci",
		Command:     "./infra/ci-source/scripts/pq-guardrails.sh",
		WorkDir:     "/repo",
		Timeout:     10 * time.Minute,
		Env:         []string{"CARGO_HOME=/cache/cargo-home"},
	})
	// The edit/test loop: just the unit tests a change can break, in parallel
	// (luna/ci-fast.sh). The gate (luna-ci) adds clippy, the musl and desktop
	// builds, Android and the OS script checks.
	DefaultRegistry.Add(&Test{
		ID:          "luna-fast",
		Name:        "Luna Fast Tests",
		Description: "Run luna/ci-fast.sh (Rust workspace tests and web unit tests, in parallel)",
		Type:        TestTypeUnit,
		Container:   LocalImagePrefix + "luna-ci",
		Command:     "./luna/ci-fast.sh",
		WorkDir:     "/repo",
		Tmpfs:       lunaTmpfs,
		Timeout:     30 * time.Minute,
		Env: []string{
			"CARGO_HOME=/cache/cargo-home",
			"npm_config_cache=/cache/npm",
		},
	})
}
