package security

import (
	"fmt"
	"log/slog"
	"net"
	"os"
	"regexp"
	"strings"

	"gt.plainskill.net/LibreLoom/Sol/internal/config"
)

var (
	warningLogger = slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{
		Level: slog.LevelWarn,
	}))
	infoLogger = slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))
)

const (
	DevModeWarning = `
╔══════════════════════════════════════════════════════════════════════╗
║                    ⚠️  DEVELOPMENT MODE ACTIVE  ⚠️                   ║
╠══════════════════════════════════════════════════════════════════════╣
║                                                                      ║
║  This server is running in DEVELOPMENT mode.                         ║
║                                                                      ║
║  SECURITY IMPLICATIONS:                                              ║
║  • Authentication bypass is enabled (dev-token: "dev-token")         ║
║  • CORS is configured to allow all origins                           ║
║  • Debug logging is enabled                                          ║
║  • Additional endpoints may be exposed                               ║
║                                                                      ║
║  PRODUCTION USE ONLY IF:                                             ║
║  • You understand the security implications                          ║
║  • The server is not exposed to the public internet                  ║
║  • You have reviewed and accepted the risks                          ║
║                                                                      ║
║  TO ENABLE DEV MODE: Set SOL_INSECURE_DEV=true                ║
║  TO SECURE: Set server.mode to "production" in configuration.        ║
╚══════════════════════════════════════════════════════════════════════╝`
)

const (
	InsecureConfigWarning = `
╔════════════════════════════════════════════════════════════════════════════════════════╗
║                                   ⚠️  INSECURE CONFIGURATION DETECTED  ⚠️                                   ║
╠════════════════════════════════════════════════════════════════════════════════════════╣`
)

type SecurityIssue struct {
	Severity       string
	Category       string
	Message        string
	Recommendation string
}

// MinCSRFSecretLength is the shortest CSRF secret Sol accepts. CSRF tokens
// are HMAC-SHA256 signatures over the user id, a timestamp, and a nonce, so
// a key shorter than the hash output weakens every signature it makes.
const MinCSRFSecretLength = 32

type ValidationResult struct {
	Issues    []SecurityIssue
	Passed    bool
	IsDevMode bool
}

func ValidateConfig() *ValidationResult {
	cfg := config.Get()
	result := &ValidationResult{
		Issues:    make([]SecurityIssue, 0),
		Passed:    true,
		IsDevMode: cfg.Server.Mode == "development",
	}

	if result.IsDevMode {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "HIGH",
			Category:       "Mode",
			Message:        "Server is running in development mode",
			Recommendation: "Set server.mode to 'production' for production use",
		})
		result.Passed = false
	}
	validateDevModeSettings(cfg, result)

	validateCORS(cfg, result)
	validateSecrets(cfg, result)
	validateNetworkBindings(cfg, result)
	validateLogging(cfg, result)
	validateRuntime(cfg, result)
	validateCSRF(cfg, result)

	return result
}

func validateDevModeSettings(cfg *config.Config, result *ValidationResult) {
	if !result.IsDevMode {
		return
	}

	devTokenEnabled := os.Getenv("SOL_DEV_TOKEN_ENABLED")
	if devTokenEnabled == "" {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "CRITICAL",
			Category:       "Dev Mode",
			Message:        "Dev token authentication bypass is implicitly enabled",
			Recommendation: "Set SOL_DEV_TOKEN_ENABLED=false to explicitly disable, or run in production mode",
		})
		result.Passed = false
	} else if devTokenEnabled == "true" {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "CRITICAL",
			Category:       "Dev Mode",
			Message:        "Dev token authentication bypass is explicitly enabled via environment variable",
			Recommendation: "Set SOL_DEV_TOKEN_ENABLED=false or run in production mode",
		})
		result.Passed = false
	}
}

func validateCORS(cfg *config.Config, result *ValidationResult) {
	if len(cfg.CORS.AllowedOrigins) == 0 {
		severity := "MEDIUM"
		if result.IsDevMode {
			severity = "HIGH"
		}
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       severity,
			Category:       "CORS",
			Message:        "CORS allowed_origins is empty, defaulting to wildcard (*)",
			Recommendation: "Explicitly configure allowed_origins with specific domains",
		})
		if result.IsDevMode {
			result.Passed = false
		}
	} else {
		for _, origin := range cfg.CORS.AllowedOrigins {
			if origin == "*" {
				result.Issues = append(result.Issues, SecurityIssue{
					Severity:       "HIGH",
					Category:       "CORS",
					Message:        "CORS allowed_origins contains wildcard (*) which allows any origin",
					Recommendation: "Replace wildcard with specific domain patterns",
				})
				result.Passed = false
				break
			}
		}
	}
}

func validateSecrets(cfg *config.Config, result *ValidationResult) {
	if cfg.Auth.JWTSecret == "" {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "HIGH",
			Category:       "Authentication",
			Message:        "JWT secret is not configured",
			Recommendation: "Set auth.jwt_secret in config or SOL_AUTH_JWT_SECRET environment variable",
		})
		result.Passed = false
	} else if isLikelyHardcoded(cfg.Auth.JWTSecret) {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "MEDIUM",
			Category:       "Authentication",
			Message:        "JWT secret appears to be hardcoded in config file",
			Recommendation: "Use SOL_AUTH_JWT_SECRET environment variable for secrets",
		})
	}

	if cfg.Auth.CSRFSecret == "" {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "HIGH",
			Category:       "CSRF",
			Message:        "CSRF secret is not configured",
			Recommendation: "Set auth.csrf_secret in config or SOL_AUTH_CSRF_SECRET environment variable",
		})
		result.Passed = false
	} else if isLikelyHardcoded(cfg.Auth.CSRFSecret) {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "MEDIUM",
			Category:       "CSRF",
			Message:        "CSRF secret appears to be hardcoded in config file",
			Recommendation: "Use SOL_AUTH_CSRF_SECRET environment variable for secrets",
		})
	}

	if cfg.Auth.OffsiteEncryptionKey == "" {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "HIGH",
			Category:       "Encryption",
			Message:        "Offsite backup encryption key is not configured",
			Recommendation: "Set auth.offsite_encryption_key in config or SOL_AUTH_OFFSITE_ENCRYPTION_KEY environment variable",
		})
		result.Passed = false
	} else if cfg.Auth.OffsiteEncryptionKey == cfg.Auth.CSRFSecret {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "HIGH",
			Category:       "Encryption",
			Message:        "Offsite backup encryption key is the same as the CSRF secret",
			Recommendation: "Use a dedicated key for auth.offsite_encryption_key to isolate offsite backup credential encryption from CSRF protection",
		})
		result.Passed = false
	}
}

func validateNetworkBindings(cfg *config.Config, result *ValidationResult) {
	if cfg.Server.Host == "0.0.0.0" {
		severity := "HIGH"
		if result.IsDevMode {
			severity = "MEDIUM"
		}
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       severity,
			Category:       "Network",
			Message:        "Server binding to all interfaces (0.0.0.0) exposes the API without TLS",
			Recommendation: "Bind to 127.0.0.1 and let the reverse proxy (Caddy) handle external access",
		})
		if !result.IsDevMode {
			result.Passed = false
		}
	}
}

func validateLogging(cfg *config.Config, result *ValidationResult) {
	if strings.ToLower(cfg.Logging.Level) == "debug" && result.IsDevMode {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "MEDIUM",
			Category:       "Logging",
			Message:        "Debug logging is enabled",
			Recommendation: "Use 'info' or 'warn' level in production",
		})
	}
}

func validateRuntime(cfg *config.Config, result *ValidationResult) {
	if cfg.Runtime.Method == "tcp" {
		severity := "HIGH"
		if result.IsDevMode {
			severity = "CRITICAL"
		}
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       severity,
			Category:       "Runtime",
			Message:        "Container runtime connection via TCP without TLS",
			Recommendation: "Use Unix socket or SSH method, or enable TLS for TCP connections",
		})
		result.Passed = false
	}
}

func validateCSRF(cfg *config.Config, result *ValidationResult) {
	// An empty secret is a different finding (validateSecrets): Sol writes a
	// fresh one on first start, so only a secret that is there but too short
	// is a misconfiguration — and one that must not reach production.
	if err := ValidateCSRFSecret(cfg.Auth.CSRFSecret); err != nil {
		result.Issues = append(result.Issues, SecurityIssue{
			Severity:       "CRITICAL",
			Category:       "CSRF",
			Message:        fmt.Sprintf("CSRF secret is shorter than %d bytes", MinCSRFSecretLength),
			Recommendation: "Use a cryptographically secure secret of at least 32 bytes (SOL_AUTH_CSRF_SECRET or auth.csrf_secret)",
		})
		result.Passed = false
	}
}

// ValidateCSRFSecret reports whether secret is strong enough to sign CSRF
// tokens. An empty secret is not an error here: Sol generates and persists
// one on first start (see ensureSecrets).
func ValidateCSRFSecret(secret string) error {
	if secret == "" {
		return nil
	}
	if len(secret) < MinCSRFSecretLength {
		return fmt.Errorf(
			"the CSRF secret is %d bytes long; it must be at least %d bytes",
			len(secret),
			MinCSRFSecretLength,
		)
	}
	return nil
}

func isLikelyHardcoded(secret string) bool {
	if len(secret) < 32 {
		return false
	}

	commonPatterns := []string{
		"changeme",
		"password",
		"secret",
		"your-",
		"replace",
		"example",
		"default",
		"test",
	}

	secretLower := strings.ToLower(secret)
	for _, pattern := range commonPatterns {
		if strings.Contains(secretLower, pattern) {
			return true
		}
	}

	base64Regex := regexp.MustCompile(`^[A-Za-z0-9+/]+=*$`)
	if base64Regex.MatchString(secret) && len(secret) == 44 {
		return false
	}

	return false
}

func PrintSecurityBanner(result *ValidationResult) {
	if result.IsDevMode {
		fmt.Fprintln(os.Stderr, DevModeWarning)
		warningLogger.Warn("Development mode is active with security implications")
	}

	if len(result.Issues) > 0 {
		fmt.Fprintln(os.Stderr, InsecureConfigWarning)
		for _, issue := range result.Issues {
			fmt.Fprintf(os.Stderr, "║  [%s] %s: %s\n", issue.Severity, issue.Category, issue.Message)
			fmt.Fprintf(os.Stderr, "║     -> %s\n", issue.Recommendation)
		}
		fmt.Fprintln(os.Stderr, "╚════════════════════════════════════════════════════════════════════════════════════════╝")
	}

	if result.Passed {
		infoLogger.Info("Security validation passed", "mode", "production-ready")
	}
}

func ValidateProductionReadiness() error {
	result := ValidateConfig()

	PrintSecurityBanner(result)

	if result.IsDevMode {
		cfg := config.Get()

		if os.Getenv("SOL_INSECURE_DEV") == "true" {
			warningLogger.Warn("Insecure development mode explicitly enabled via SOL_INSECURE_DEV=true")
			return nil
		}

		if IsLoopback(cfg.Server.Host) {
			warningLogger.Warn("Running in development mode on localhost - security checks relaxed for local development")
			return nil
		}

		allowProductionDevMode := os.Getenv("SOL_ALLOW_DEV_MODE_IN_PRODUCTION")
		if allowProductionDevMode == "true" {
			warningLogger.Warn("Development mode explicitly enabled in non-local environment")
			return nil
		}

		return fmt.Errorf("server is in development mode which is not suitable for production use. Set server.mode to 'production' or:\n  - For local development: Set SOL_INSECURE_DEV=true (acknowledge risks)\n  - For isolated networks: Set SOL_ALLOW_DEV_MODE_IN_PRODUCTION=true")
	}

	failedCritical := false
	var blocking []string
	for _, issue := range result.Issues {
		if issue.Severity == "CRITICAL" {
			failedCritical = true
			blocking = append(blocking, fmt.Sprintf("%s (%s)", issue.Message, issue.Recommendation))
		}
	}

	if failedCritical {
		return fmt.Errorf(
			"critical security issues detected: %s. Please review the warnings above",
			strings.Join(blocking, "; "),
		)
	}

	return nil
}

func IsLoopback(host string) bool {
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return true
	}
	ip := net.ParseIP(host)
	if ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}
