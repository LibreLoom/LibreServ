package config

import (
	"os"
	"strings"
	"sync"

	"github.com/spf13/viper"
)

// C is the loaded configuration.
var C Config

// settingsMu guards the two settings objects that Admin -> Connections rewrites
// while requests are already reading them (Stripe on every webhook and
// checkout, Cloudflare on every tunnel and DNS call). C is written at load
// time only; after that these two are replaced through SetStripe and
// SetCloudflare and read through Stripe and Cloudflare.
var settingsMu sync.RWMutex

// Stripe returns the current Stripe settings. Each caller gets its own copy,
// so an Admin -> Connections update can never show half of the old value and
// half of the new one.
func Stripe() StripeConfig {
	settingsMu.RLock()
	defer settingsMu.RUnlock()
	return C.Stripe
}

// SetStripe replaces the Stripe settings in one step.
func SetStripe(c StripeConfig) {
	settingsMu.Lock()
	defer settingsMu.Unlock()
	C.Stripe = c
}

// Cloudflare returns the current Cloudflare settings as a complete copy.
func Cloudflare() CloudflareConfig {
	settingsMu.RLock()
	defer settingsMu.RUnlock()
	return C.Cloudflare
}

// SetCloudflare replaces the Cloudflare settings in one step.
func SetCloudflare(c CloudflareConfig) {
	settingsMu.Lock()
	defer settingsMu.Unlock()
	C.Cloudflare = c
}

type Config struct {
	Server     ServerConfig     `mapstructure:"server"`
	Auth       AuthConfig       `mapstructure:"auth"`
	Database   DatabaseConfig   `mapstructure:"database"`
	DataDir    string           `mapstructure:"data_dir"`
	Cloudflare CloudflareConfig `mapstructure:"cloudflare"`
	Stripe     StripeConfig     `mapstructure:"stripe"`
	Backup     BackupConfig     `mapstructure:"backup"`
	Mail       MailConfig       `mapstructure:"mail"`
	// TrustedProxies is a comma-separated list of proxy IPs/CIDRs whose
	// forwarding headers (CF-Connecting-IP, X-Real-IP, X-Forwarded-For) may be
	// believed. Loopback is always trusted, so the shipped Caddy on 127.0.0.1
	// needs no entry. LUNACONNECT_TRUSTED_PROXIES.
	TrustedProxies string `mapstructure:"trusted_proxies"`
}

type ServerConfig struct {
	Address    string `mapstructure:"address"`
	Port       int    `mapstructure:"port"`
	BaseURL    string `mapstructure:"base_url"`
	PublicZone string `mapstructure:"public_zone"`
	AtRestKey  string `mapstructure:"at_rest_key"`
	WebDir     string `mapstructure:"web_dir"`
}

// AuthConfig covers staff admin login (separate from customer accounts).
type AuthConfig struct {
	// AdminSeedToken gates POST /admin/seed when set (X-Seed-Token header).
	// Empty allows seed only from loopback.
	AdminSeedToken  string `mapstructure:"admin_seed_token"`
	SessionTTLHours int    `mapstructure:"session_ttl_hours"`
}

type DatabaseConfig struct {
	Driver string `mapstructure:"driver"` // sqlite (default) or postgres
	Path   string `mapstructure:"path"`   // sqlite file path
	URL    string `mapstructure:"url"`    // postgres DSN
}

type CloudflareConfig struct {
	AccountID string `mapstructure:"account_id"`
	APIToken  string `mapstructure:"api_token"`
	ZoneID    string `mapstructure:"zone_id"`
}

type StripeConfig struct {
	SecretKey      string `mapstructure:"secret_key"`
	PublishableKey string `mapstructure:"publishable_key"`
	WebhookSecret  string `mapstructure:"webhook_secret"`
	// PriceID: usage-based storage price linked to MeterEventName ($0.008/GB-mo).
	// The monthly minimum ($3 once anything is stored) is applied by topping up
	// the reported storage quantity, not by changing this price.
	PriceID string `mapstructure:"price_id"`
	// MeterEventName: Billing Meter for average storage GB (aggregation Last).
	// We compute month-to-date average ourselves and report that gauge value.
	MeterEventName string `mapstructure:"meter_event_name"`
	// EgressPriceID: usage-based price for egress overage ($0.01/GB) linked to
	// EgressMeterEventName. Free under 3× average storage — only overage is reported.
	EgressPriceID string `mapstructure:"egress_price_id"`
	// EgressMeterEventName: Billing Meter for egress overage GB (aggregation Last).
	EgressMeterEventName string `mapstructure:"egress_meter_event_name"`
	Enabled              bool   `mapstructure:"enabled"`
}

type BackupConfig struct {
	// Driver selects object storage: "auto" (B2 when Admin -> Connections has
	// an enabled backup provider, else local), "b2", or "local".
	Driver          string `mapstructure:"driver"`
	MaxObjectBytes  int64  `mapstructure:"max_object_bytes"`
	MaxAccountBytes int64  `mapstructure:"max_account_bytes"`
}

// MailConfig is server-only transactional mail: verification links and
// billing notices. Admin -> Connections is the primary source; these are the
// fallback when no enabled smtp provider exists.
type MailConfig struct {
	NightmailAPIKey string `mapstructure:"nightmail_api_key"`
	From            string `mapstructure:"from"`
	// BaseURL is the Nightmail API origin, e.g. https://nightmail.dev or a
	// self-hosted installation. Empty uses the hosted default.
	BaseURL string `mapstructure:"base_url"`
}

func Load(path string) error {
	viper.SetConfigFile(path)
	viper.SetEnvPrefix("LUNACONNECT")
	viper.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	viper.AutomaticEnv()
	setDefaults()
	if err := viper.ReadInConfig(); err != nil {
		_ = viper.Unmarshal(&C)
		return err
	}
	return viper.Unmarshal(&C)
}

func setDefaults() {
	viper.SetDefault("server.address", "0.0.0.0")
	viper.SetDefault("server.port", 8092)
	viper.SetDefault("server.base_url", "https://connect.luna.libreloom.org")
	viper.SetDefault("server.public_zone", "luna.servers.libreloom.org")
	viper.SetDefault("database.driver", "sqlite")
	viper.SetDefault("database.path", "dev/luna-connect.db")
	viper.SetDefault("data_dir", "dev/data")
	viper.SetDefault("trusted_proxies", "")
	viper.SetDefault("backup.driver", "auto")
	viper.SetDefault("server.web_dir", "web/dist")
	viper.SetDefault("auth.session_ttl_hours", 168)
	viper.SetDefault("mail.from", "Luna Connect <noreply@mail.libreloom.org>")
	viper.SetDefault("mail.base_url", "https://nightmail.dev")
}

func (c CloudflareConfig) Ready() bool {
	return c.AccountID != "" && c.APIToken != "" && c.ZoneID != ""
}

func (c StripeConfig) Ready() bool {
	return c.Enabled && c.SecretKey != ""
}

// WebhookReady is true when Stripe is on and the signing secret for
// POST /api/v1/billing/webhook is configured (Admin -> Connections or yaml).
func (c StripeConfig) WebhookReady() bool {
	return c.Enabled && strings.TrimSpace(c.WebhookSecret) != ""
}

// DevMode is explicit local/dev only (LUNACONNECT_DEV=1/true/yes).
// stripe.enabled: false is not a production bypass by itself.
func DevMode() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("LUNACONNECT_DEV")))
	return v == "1" || v == "true" || v == "yes"
}

func CookieSecure() bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(C.Server.BaseURL)), "https://")
}
