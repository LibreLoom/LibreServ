package services

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"gt.plainskill.net/LibreLoom/SolConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/SolConnect/internal/catalog"
	"gt.plainskill.net/LibreLoom/SolConnect/internal/config"
	"gt.plainskill.net/LibreLoom/SolConnect/internal/models"
	"gt.plainskill.net/LibreLoom/SolConnect/internal/providers"
	"gt.plainskill.net/LibreLoom/SolConnect/internal/security"
	"gt.plainskill.net/LibreLoom/SolConnect/internal/smtp"
)

// ProvisioningService handles service credential provisioning.
type ProvisioningService struct {
	db        *sql.DB
	providers *providers.Service
	b2        *providers.B2Client
	resend    *providers.ResendClient
	dns       *providers.CloudflareClient
	tunnel    *providers.TunnelClient
	models    *models.Service
}

// NewProvisioningService creates a provisioning service with default upstream clients.
func NewProvisioningService(db *sql.DB) *ProvisioningService {
	return &ProvisioningService{
		db:        db,
		providers: providers.NewService(db),
		b2:        providers.NewB2Client(nil),
		resend:    providers.NewResendClient(nil),
		dns:       providers.NewCloudflareClient(nil),
		tunnel:    providers.NewTunnelClient(nil),
		models:    models.NewService(db),
	}
}

// Provision generates and stores credentials for a service.
func (s *ProvisioningService) Provision(deviceID, serviceType, clientIP string) (map[string]any, error) {
	// Enforce plan quotas before doing any real work.
	switch serviceType {
	case "backup", "tunnel", "smtp", "ai":
		_, allowed, err := billing.NewService(s.db).CheckQuota(deviceID, serviceType, 1)
		if err != nil {
			return nil, fmt.Errorf("could not check your plan quota. Please try again in a moment")
		}
		if !allowed {
			return nil, fmt.Errorf("this service is not included in your current plan. Upgrade in Settings -> Subscription to enable it")
		}
	}

	// Check if active credentials already exist for this device+service.
	// If so, return them instead of generating new ones. This prevents
	// credential rotation on every Provision call, which would invalidate
	// any sessions using the old credentials (e.g. AI chat sessions).
	var existingCreds string
	err := s.db.QueryRow(
		`SELECT credentials_json FROM service_credentials
		 WHERE device_id = $1 AND service_type = $2 AND is_active = TRUE`,
		deviceID, serviceType).Scan(&existingCreds)
	if err == nil && existingCreds != "" {
		var creds map[string]any
		if json.Unmarshal([]byte(existingCreds), &creds) == nil {
			return creds, nil
		}
	}

	creds, err := s.generateCredentials(deviceID, serviceType, clientIP)
	if err != nil {
		return nil, err
	}
	if creds == nil {
		return nil, fmt.Errorf("unknown service type: %s", serviceType)
	}

	credsJSON := mustJSON(creds)
	_, err = s.db.Exec(
		`INSERT INTO service_credentials (id, device_id, service_type, credentials_json, provisioned_at, is_active)
		 VALUES ($1, $2, $3, $4, $5, TRUE)
		 ON CONFLICT(device_id, service_type) DO UPDATE SET
		   credentials_json = excluded.credentials_json,
		   provisioned_at = excluded.provisioned_at,
		   is_active = TRUE`,
		security.GenerateID("cred"), deviceID, serviceType, credsJSON, time.Now())
	if err != nil {
		return nil, err
	}

	return creds, nil
}

// Revoke deactivates credentials for a service on a device. For the tunnel
// service, the Cloudflare named tunnel is deleted first so the remote tunnel
// does not leak after the credentials are revoked.
func (s *ProvisioningService) Revoke(deviceID, serviceType string) error {
	if serviceType == "tunnel" {
		if err := s.deleteDeviceTunnel(deviceID); err != nil {
			return err
		}
	}
	_, err := s.db.Exec(
		"UPDATE service_credentials SET is_active = FALSE, revoked_at = $1 WHERE device_id = $2 AND service_type = $3",
		time.Now(), deviceID, serviceType)
	return err
}

// deleteDeviceTunnel deletes the device's Cloudflare named tunnel (if one
// exists) and removes its tunnel credentials row. Safe to call when no tunnel
// is provisioned — it is a no-op then. Used so re-provisioning and revocation
// never leave orphaned named tunnels behind in Cloudflare.
func (s *ProvisioningService) deleteDeviceTunnel(deviceID string) error {
	var credsJSON string
	err := s.db.QueryRow(
		`SELECT credentials_json FROM service_credentials
		 WHERE device_id = $1 AND service_type = 'tunnel'`,
		deviceID).Scan(&credsJSON)
	if err == sql.ErrNoRows {
		return nil // no tunnel provisioned
	}
	if err != nil {
		return fmt.Errorf("look up tunnel credentials: %w", err)
	}

	var creds struct {
		Tunnel struct {
			TunnelID string `json:"tunnel_id"`
		} `json:"tunnel"`
	}
	_ = json.Unmarshal([]byte(credsJSON), &creds)

	if creds.Tunnel.TunnelID != "" {
		prov, err := s.providers.FindEnabled("tunnel")
		if err != nil {
			return fmt.Errorf("look up tunnel provider: %w", err)
		}
		if prov != nil {
			accountID := prov.Credential("account_id", "")
			apiToken := prov.Credential("api_token", "")
			if accountID != "" && apiToken != "" {
				if err := s.tunnel.DeleteTunnel(accountID, apiToken, creds.Tunnel.TunnelID); err != nil {
					// A tunnel that is already gone remotely (or a provider hiccup)
					// should not block the local cleanup — log and continue.
					slog.Warn("could not delete Cloudflare tunnel",
						"device_id", deviceID, "tunnel_id", creds.Tunnel.TunnelID, "error", err)
				}
			}
		}
	}

	// Remove the credentials row so re-provisioning starts fresh.
	_, err = s.db.Exec(
		`DELETE FROM service_credentials WHERE device_id = $1 AND service_type = 'tunnel'`,
		deviceID)
	return err
}

func (s *ProvisioningService) generateCredentials(deviceID, service, clientIP string) (map[string]any, error) {
	sub := s.deviceSubdomainPrefix(deviceID)

	switch service {
	case "smtp":
		return s.generateSMTP(deviceID)
	case "domain":
		return s.generateDomain(deviceID, sub, clientIP)
	case "backup":
		return s.generateBackup(sub)
	case "tunnel":
		return s.generateTunnel(deviceID, sub)
	case "ai":
		return s.generateAI(deviceID, sub)
	default:
		return nil, nil
	}
}

// deviceSubdomainPrefix returns the device's subdomain prefix — either the
// user-chosen one stored in devices.subdomain, or the last 8 chars of the
// device ID (the historical default).
func (s *ProvisioningService) deviceSubdomainPrefix(deviceID string) string {
	var stored string
	if err := s.db.QueryRow(`SELECT subdomain FROM devices WHERE id = $1`, deviceID).Scan(&stored); err == nil && stored != "" {
		return stored
	}
	sub := deviceID
	if len(sub) >= 8 {
		sub = sub[len(sub)-8:]
	}
	return sub
}

// generateSMTP provisions SMTP credentials for the device's Connect SMTP relay.
// Each account has a username and smtp_password stored in customer_accounts.
// The device's local SMTP relay will use these credentials to authenticate
// with Connect's SMTP server, which forwards to Resend.
func (s *ProvisioningService) generateSMTP(deviceID string) (map[string]any, error) {
	// Look up the account's username and smtp_password via the device
	var username, smtpPassword string
	err := s.db.QueryRow(
		`SELECT ca.username, ca.smtp_password
		 FROM customer_accounts ca
		 JOIN devices d ON d.account_id = ca.id
		 WHERE d.id = $1 AND ca.is_active = TRUE`,
		deviceID).Scan(&username, &smtpPassword)
	if err != nil {
		return nil, fmt.Errorf("could not find SMTP credentials for this device. Make sure your account has a username set")
	}
	if username == "" || smtpPassword == "" {
		return nil, fmt.Errorf("your account does not have SMTP credentials set up. Please contact support")
	}

	// Public hostname of the Connect SMTP relay. MUST be a DNS-only (grey-cloud)
	// record — connect.serv.libreloom.org is Cloudflare-proxied, and the free
	// proxy does not forward raw TCP on port 2525, so devices could never reach
	// the relay through it (SMTP provisioning failed validation).
	relayHost := config.C.SMTP.RelayPublicHost
	if relayHost == "" {
		relayHost = "smtp.serv.libreloom.org"
	}

	relayPort := 2525

	fromAddr := smtp.SendingAddress(username)

	return map[string]any{
		"smtp": map[string]any{
			"host":     relayHost,
			"port":     relayPort,
			"username": username,
			"password": smtpPassword,
			"from":     fromAddr,
			"use_tls":  true, // STARTTLS: the relay refuses AUTH before it
		},
	}, nil
}

func (s *ProvisioningService) generateBackup(sub string) (map[string]any, error) {
	prov, err := s.providers.FindEnabled("backup")
	if err != nil {
		return nil, fmt.Errorf("could not look up backup provider: %w", err)
	}

	// Endpoints from providers include their scheme; strip it so the restic
	// repo path stays a well-formed s3:https://host/... URL.
	trimScheme := func(u string) string {
		return strings.TrimPrefix(strings.TrimPrefix(u, "https://"), "http://")
	}

	// Prefer a configured Backblaze B2 provider; fall back to legacy S3 config.
	if prov != nil && prov.Credential("account_id", "") != "" && prov.Credential("application_key", "") != "" {
		bucketPrefix := prov.Setting("bucket_prefix", "sol-backup")
		bucketName := fmt.Sprintf("%s-%s", bucketPrefix, sub)
		creds, err := s.b2.ProvisionBucket(prov.Credential("account_id", ""), prov.Credential("application_key", ""), bucketName)
		if err != nil {
			return nil, fmt.Errorf("could not create backup bucket: %w", err)
		}
		return map[string]any{
			"backup": map[string]any{
				"repo_type": "s3",
				"repo_path": fmt.Sprintf("s3:https://%s/%s", trimScheme(creds.Endpoint), creds.BucketName),
				"password":  security.RandomPassword(32),
				"env": map[string]string{
					"AWS_ACCESS_KEY_ID":     creds.KeyID,
					"AWS_SECRET_ACCESS_KEY": creds.Key,
				},
			},
		}, nil
	}

	if config.C.Backup.Endpoint == "" {
		return nil, fmt.Errorf("no backup provider is configured. Add one in the admin portal under Service Providers")
	}

	return map[string]any{
		"backup": map[string]any{
			"repo_type": "s3",
			"repo_path": fmt.Sprintf("s3:https://%s/%s/%s",
				trimScheme(config.C.Backup.Endpoint), config.C.Backup.BucketPrefix, sub),
			"password": security.RandomPassword(32),
			"env": map[string]string{
				"AWS_ACCESS_KEY_ID":     sub + security.RandomString(8),
				"AWS_SECRET_ACCESS_KEY": security.RandomPassword(40),
			},
		},
	}, nil
}

func (s *ProvisioningService) generateDomain(deviceID, sub, clientIP string) (map[string]any, error) {
	var planID string
	if err := s.db.QueryRow("SELECT plan_id FROM devices WHERE id = $1", deviceID).Scan(&planID); err != nil {
		return nil, fmt.Errorf("could not find your device plan: %w", err)
	}

	plan := catalog.PlanByID(planID)
	if plan == nil {
		plan = catalog.PlanByID("free")
	}

	// The device's assigned reachable domain (e.g. "68dcdde9.servers.libreloom.org").
	deviceDomain := strings.Replace(plan.Limits.Domain, "*", sub, 1)

	prov, err := s.providers.FindEnabled("dns")
	if err != nil {
		return nil, fmt.Errorf("could not look up DNS provider: %w", err)
	}
	// The DNS zone where records are created (e.g. "libreloom.org"). Distinct
	// from the device's assigned domain — the provider zone must NOT replace it.
	zone := prov.Setting("zone", "")
	dnsManaged := false

	// Provision the ACM wildcard edge cert for the device domain
	// (*.8ea1f9c2.servers.libreloom.org) so every app subdomain under the
	// device is covered by Cloudflare's edge TLS. Non-fatal: cert issuance is
	// async on Cloudflare's side; the device stays reachable via the tunnel.
	if prov != nil && prov.Credential("api_token", "") != "" && zone != "" {
		wildcardHost := "*." + deviceDomain
		if _, err := s.dns.CreateCustomHostname(prov.Credential("api_token", ""), zone, wildcardHost); err != nil {
			slog.Warn("could not provision ACM wildcard cert for device", "hostname", wildcardHost, "error", err)
		}
	}
	if prov != nil && prov.Credential("api_token", "") != "" {
		// Full reachable hostname so the record is created correctly regardless
		// of the provider zone (CreateRecord uses it as-is when it has a dot).
		recordName := deviceDomain

		// Check if the device has a provisioned tunnel. If so, create a
		// CNAME pointing at the tunnel instead of an A record to the IP.
		tunnelID := s.findDeviceTunnelID(deviceID)
		if tunnelID != "" {
			cnameTarget := fmt.Sprintf("%s.cfargotunnel.com", tunnelID)
			dnsManaged, _ = s.dns.CreateCNAME(
				prov.Credential("api_token", ""),
				zone,
				recordName,
				cnameTarget,
			)
		} else {
			// No tunnel — fall back to A record with the device IP.
			ip := clientIP
			if ip == "" {
				ip = "127.0.0.1"
			}
			dnsManaged, _ = s.dns.CreateRecord(
				prov.Credential("api_token", ""),
				"",
				zone,
				recordName,
				"A",
				ip,
				600,
			)
		}
	} else if config.C.DNS.Provider != "" && config.C.DNS.APIToken != "" && config.C.DNS.Zone != "" {
		// Legacy fallback: we only know the zone, so create the record under it.
		ip := clientIP
		if ip == "" {
			ip = "127.0.0.1"
		}
		legacyZone := config.C.DNS.Zone
		dnsManaged, _ = s.dns.CreateRecord(
			config.C.DNS.APIToken,
			"",
			legacyZone,
			deviceDomain,
			"A",
			ip,
			600,
		)
	}

	return map[string]any{
		"domain": map[string]any{
			"domain":      deviceDomain,
			"provider":    "connect",
			"auto_https":  true,
			"dns_managed": dnsManaged,
		},
	}, nil
}

// generateTunnel creates a Cloudflare Tunnel for the device and returns the
// tunnel token the device uses to run cloudflared. The tunnel is named after
// the device for easy identification in the Cloudflare dashboard.
// The tunnel's initial ingress routes the device's base hostname to the
// device's Caddy (http://localhost:80), which handles app-level routing.
func (s *ProvisioningService) generateTunnel(deviceID, sub string) (map[string]any, error) {
	// Supersede cleanup: delete any existing tunnel for this device before
	// creating a new one, so re-provisioning never leaks named tunnels.
	if err := s.deleteDeviceTunnel(deviceID); err != nil {
		return nil, err
	}

	prov, err := s.providers.FindEnabled("tunnel")
	if err != nil {
		return nil, fmt.Errorf("could not look up tunnel provider: %w", err)
	}

	if prov == nil || prov.Credential("api_token", "") == "" || prov.Credential("account_id", "") == "" {
		return nil, fmt.Errorf("tunnel provider is not configured. Add a Cloudflare tunnel provider in the admin portal under Service Providers (service: tunnel)")
	}

	accountID := prov.Credential("account_id", "")
	apiToken := prov.Credential("api_token", "")
	tunnelName := fmt.Sprintf("sol-%s", sub)

	creds, err := s.tunnel.CreateTunnel(accountID, apiToken, tunnelName)
	if err != nil {
		return nil, fmt.Errorf("could not create tunnel: %w", err)
	}

	// Configure initial ingress with the device base hostname.
	// The device's Caddy (http://localhost:80) handles routing to individual
	// app containers based on the Host header.
	baseHostname := s.deviceHostname(deviceID, sub)
	if baseHostname != "" {
		_ = s.tunnel.ConfigureIngress(accountID, apiToken, creds.TunnelID, baseHostname, "http://localhost:80")
	}

	return map[string]any{
		"tunnel": map[string]any{
			"provider":     "cloudflare",
			"tunnel_token": creds.Token,
			"tunnel_id":    creds.TunnelID,
		},
	}, nil
}

// deviceHostname returns the full hostname for a device based on its plan.
// e.g. "abc12345.free.servers.libreloom.org" for free plan.
// generateAI provisions AI credentials using the models service to resolve
// the provider and model for the device's plan tier. Falls back to
// config inference base URL if no models are configured.
func (s *ProvisioningService) generateAI(deviceID, sub string) (map[string]any, error) {
	var planID string
	_ = s.db.QueryRow("SELECT plan_id FROM devices WHERE id = $1", deviceID).Scan(&planID)

	baseURL := ""
	apiFormat := "openai"

	if s.models != nil {
		model, err := s.models.ResolveModelForDevice("agent", planID)
		if err == nil && model != nil {
			provider, err := s.models.ResolveProvider(model)
			if err == nil && provider != nil && provider.BaseURL != "" {
				baseURL = provider.BaseURL
				if provider.APIKey != "" {
					return map[string]any{
						"ai": map[string]any{
							"base_url": baseURL,
							"api_key":  provider.APIKey,
							"format":   apiFormat,
						},
					}, nil
				}
			}
		}
	}

	// Fallback: use config or hardcoded default
	if baseURL == "" {
		baseURL = config.C.Inference.BaseURL
		if baseURL == "" {
			baseURL = "https://inference.neuralwatt.dev/v1"
		}
	}

	return map[string]any{
		"ai": map[string]any{
			"base_url": baseURL,
			"api_key":  fmt.Sprintf("nw-sk-%s-%s", sub, security.RandomPassword(24)),
			"format":   apiFormat,
		},
	}, nil
}
func (s *ProvisioningService) deviceHostname(deviceID, sub string) string {
	var planID string
	if err := s.db.QueryRow("SELECT plan_id FROM devices WHERE id = $1", deviceID).Scan(&planID); err != nil {
		return ""
	}
	plan := catalog.PlanByID(planID)
	if plan == nil {
		plan = catalog.PlanByID("free")
	}
	return strings.Replace(plan.Limits.Domain, "*", sub, 1)
}

// routeLabelRe accepts one DNS label for an app route: lowercase letters,
// digits, and interior hyphens, 1-63 characters.
var routeLabelRe = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

// checkRouteHostname confines a route to the device's own base hostname:
// exactly one extra label in front of it. Without this check a device could
// register or tear down another device's hostnames in the shared zone, so
// devices may only publish addresses inside the subdomain their own plan
// controls. Returns the normalized lowercase hostname.
func (s *ProvisioningService) checkRouteHostname(deviceID, hostname string) (string, error) {
	// The input is normalized, and so is the base: whether the stored
	// subdomain carries upper-case letters or not (the generator is
	// mixed-case), DNS names are case-insensitive and the suffix match
	// below is case-sensitive. Without this a case-variant of a route
	// under the device's *own* base would be refused as foreign.
	hostname = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(hostname), "."))
	base := strings.ToLower(s.deviceHostname(deviceID, s.deviceSubdomainPrefix(deviceID)))
	if base == "" {
		return "", fmt.Errorf("no base hostname is ready for this device yet")
	}
	suffix := "." + base
	if hostname == base || !strings.HasSuffix(hostname, suffix) {
		return "", fmt.Errorf("routes live under <app>.%s", base)
	}
	label := strings.TrimSuffix(hostname, suffix)
	if !routeLabelRe.MatchString(label) {
		return "", fmt.Errorf("route names use lowercase letters, digits, and hyphens")
	}
	return hostname, nil
}

// RegisterRoute adds a public hostname to the device's tunnel and creates a
// DNS CNAME pointing to the tunnel. Cloudflare auto-provisions an SSL cert
// for the hostname as a tunnel public hostname — no ACM needed.
// The hostname must be a subdomain of the device's base domain.
// Called by the device when installing an app (e.g. Nextcloud at
// "nextcloud.user.free.servers.libreloom.org").
func (s *ProvisioningService) RegisterRoute(deviceID, hostname string) error {
	if hostname == "" {
		return fmt.Errorf("hostname is required")
	}

	// Confine the route to this device's own subdomain before anything on
	// the shared zone is touched.
	hostname, err := s.checkRouteHostname(deviceID, hostname)
	if err != nil {
		return err
	}

	// Look up the device's tunnel credentials
	tunnelID := s.findDeviceTunnelID(deviceID)
	if tunnelID == "" {
		return fmt.Errorf("no tunnel is provisioned for this device. Enable Tunnel Access in your Connect settings first")
	}

	// Get tunnel provider credentials
	tunnelProv, err := s.providers.FindEnabled("tunnel")
	if err != nil || tunnelProv == nil {
		return fmt.Errorf("tunnel provider is not configured")
	}
	accountID := tunnelProv.Credential("account_id", "")
	apiToken := tunnelProv.Credential("api_token", "")

	// Get DNS provider
	dnsProv, err := s.providers.FindEnabled("dns")
	if err != nil || dnsProv == nil {
		return fmt.Errorf("DNS provider is not configured")
	}
	dnsToken := dnsProv.Credential("api_token", "")
	zone := dnsProv.Setting("zone", "")
	if zone == "" {
		return fmt.Errorf("DNS zone is not configured")
	}

	// Create DNS CNAME: hostname -> {tunnelID}.cfargotunnel.com
	cnameTarget := fmt.Sprintf("%s.cfargotunnel.com", tunnelID)
	if _, err := s.dns.CreateCNAME(dnsToken, zone, hostname, cnameTarget); err != nil {
		return fmt.Errorf("could not create DNS record for %s: %w", hostname, err)
	}

	// Rebuild tunnel ingress with all registered routes + base hostname
	routes, err := s.listRouteHostnames(deviceID)
	if err != nil {
		return fmt.Errorf("could not list existing routes: %w", err)
	}

	// Add the base hostname first (if known), then all app routes
	sub := s.deviceSubdomainPrefix(deviceID)
	baseHostname := s.deviceHostname(deviceID, sub)

	var ingressRoutes []providers.IngressRoute
	if baseHostname != "" {
		ingressRoutes = append(ingressRoutes, providers.IngressRoute{
			Hostname: baseHostname,
			Service:  "http://localhost:80",
		})
	}
	for _, h := range routes {
		if h != baseHostname {
			ingressRoutes = append(ingressRoutes, providers.IngressRoute{
				Hostname: h,
				Service:  "http://localhost:80",
			})
		}
	}
	// Add the new route (if not already in the list)
	alreadyExists := false
	for _, h := range routes {
		if h == hostname {
			alreadyExists = true
			break
		}
	}
	if !alreadyExists {
		ingressRoutes = append(ingressRoutes, providers.IngressRoute{
			Hostname: hostname,
			Service:  "http://localhost:80",
		})
	}

	if err := s.tunnel.ConfigureIngressMulti(accountID, apiToken, tunnelID, ingressRoutes); err != nil {
		return fmt.Errorf("could not update tunnel routing: %w", err)
	}

	// Store the route in the database
	_, err = s.db.Exec(
		`INSERT INTO device_routes (id, device_id, hostname) VALUES ($1, $2, $3)
		 ON CONFLICT (device_id, hostname) DO NOTHING`,
		security.GenerateID("route"), deviceID, hostname)
	return err
}

// UnregisterRoute removes a public hostname from the device's tunnel and
// deletes the DNS CNAME. Called by the device when removing an app.
func (s *ProvisioningService) UnregisterRoute(deviceID, hostname string) error {
	if hostname == "" {
		return fmt.Errorf("hostname is required")
	}

	// The same confinement as registration: a device only ever removes
	// addresses its own plan controls. One exception: a route this device
	// has already registered stays removable even after the plan moved the
	// base hostname — otherwise a free->paid or paid->free move would strand
	// its device_routes rows in the tunnel ingress forever. The lookup is
	// by this device's own rows, so another device's hostnames remain
	// untouchable. The original argument stays untouched for the lookup:
	// a refused call returns "" from checkRouteHostname, so reading it
	// back would search for an empty hostname and never fire.
	norm, err := s.checkRouteHostname(deviceID, hostname)
	if err != nil {
		lookup := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(hostname), "."))
		var one string
		dbErr := s.db.QueryRow("SELECT hostname FROM device_routes WHERE device_id = $1 AND hostname = $2",
			deviceID, lookup).Scan(&one)
		if dbErr != nil {
			return err
		}
		hostname = lookup
	} else {
		hostname = norm
	}

	// Delete the DNS record
	dnsProv, err := s.providers.FindEnabled("dns")
	if err == nil && dnsProv != nil {
		_ = s.dns.DeleteRecordByName(dnsProv.Credential("api_token", ""), dnsProv.Setting("zone", ""), hostname)
	}

	// Remove from database
	_, _ = s.db.Exec("DELETE FROM device_routes WHERE device_id = $1 AND hostname = $2", deviceID, hostname)

	// Rebuild tunnel ingress without the removed route
	tunnelID := s.findDeviceTunnelID(deviceID)
	if tunnelID != "" {
		tunnelProv, err := s.providers.FindEnabled("tunnel")
		if err == nil && tunnelProv != nil {
			accountID := tunnelProv.Credential("account_id", "")
			apiToken := tunnelProv.Credential("api_token", "")

			routes, _ := s.listRouteHostnames(deviceID)

			sub := s.deviceSubdomainPrefix(deviceID)
			baseHostname := s.deviceHostname(deviceID, sub)

			var ingressRoutes []providers.IngressRoute
			if baseHostname != "" {
				ingressRoutes = append(ingressRoutes, providers.IngressRoute{
					Hostname: baseHostname,
					Service:  "http://localhost:80",
				})
			}
			for _, h := range routes {
				if h != baseHostname && h != hostname {
					ingressRoutes = append(ingressRoutes, providers.IngressRoute{
						Hostname: h,
						Service:  "http://localhost:80",
					})
				}
			}

			if len(ingressRoutes) > 0 {
				_ = s.tunnel.ConfigureIngressMulti(accountID, apiToken, tunnelID, ingressRoutes)
			}
		}
	}

	return nil
}

// listRouteHostnames returns all registered route hostnames for a device.
func (s *ProvisioningService) listRouteHostnames(deviceID string) ([]string, error) {
	rows, err := s.db.Query(
		"SELECT hostname FROM device_routes WHERE device_id = $1 ORDER BY created_at", deviceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var hostnames []string
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			return nil, err
		}
		hostnames = append(hostnames, h)
	}
	return hostnames, nil
}

// findDeviceTunnelID looks up the tunnel ID for a device from the
// service_credentials table. Returns empty string if no active tunnel exists.
func (s *ProvisioningService) findDeviceTunnelID(deviceID string) string {
	var credsJSON string
	err := s.db.QueryRow(
		`SELECT credentials_json FROM service_credentials
		 WHERE device_id = $1 AND service_type = 'tunnel' AND is_active = TRUE`,
		deviceID).Scan(&credsJSON)
	if err != nil {
		return ""
	}
	// Credentials are stored wrapped under the service key
	// ({"tunnel": {"tunnel_id": ..., "tunnel_token": ...}}).
	var wrapper struct {
		Tunnel struct {
			TunnelID string `json:"tunnel_id"`
		} `json:"tunnel"`
	}
	if json.Unmarshal([]byte(credsJSON), &wrapper) != nil {
		return ""
	}
	return wrapper.Tunnel.TunnelID
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
