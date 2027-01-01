package main

import (
	"context"
	"fmt"
	"log"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strings"
	"syscall"
	"time"

	"gt.plainskill.net/LibreLoom/Sol/internal/api"
	handlersapps "gt.plainskill.net/LibreLoom/Sol/internal/api/handlers/apps"
	handlersauth "gt.plainskill.net/LibreLoom/Sol/internal/api/handlers/auth"
	handlerssystem "gt.plainskill.net/LibreLoom/Sol/internal/api/handlers/system"
	"gt.plainskill.net/LibreLoom/Sol/internal/apps"
	"gt.plainskill.net/LibreLoom/Sol/internal/audit"
	"gt.plainskill.net/LibreLoom/Sol/internal/auth"
	"gt.plainskill.net/LibreLoom/Sol/internal/auth/webauthn"
	"gt.plainskill.net/LibreLoom/Sol/internal/config"
	"gt.plainskill.net/LibreLoom/Sol/internal/connect"
	"gt.plainskill.net/LibreLoom/Sol/internal/database"
	"gt.plainskill.net/LibreLoom/Sol/internal/email"
	"gt.plainskill.net/LibreLoom/Sol/internal/jobqueue"
	"gt.plainskill.net/LibreLoom/Sol/internal/jobs"
	"gt.plainskill.net/LibreLoom/Sol/internal/logger"
	"gt.plainskill.net/LibreLoom/Sol/internal/monitoring"
	"gt.plainskill.net/LibreLoom/Sol/internal/network"
	"gt.plainskill.net/LibreLoom/Sol/internal/notify"
	"gt.plainskill.net/LibreLoom/Sol/internal/oidc"
	"gt.plainskill.net/LibreLoom/Sol/internal/podman"
	"gt.plainskill.net/LibreLoom/Sol/internal/security"
	"gt.plainskill.net/LibreLoom/Sol/internal/settings"
	"gt.plainskill.net/LibreLoom/Sol/internal/setup"
	"gt.plainskill.net/LibreLoom/Sol/internal/storage"
	"gt.plainskill.net/LibreLoom/Sol/internal/storage/restic"
	"gt.plainskill.net/LibreLoom/Sol/internal/system"
	"gt.plainskill.net/LibreLoom/Sol/internal/wifi"
)

func main() {
	// Small-box default: collect garbage earlier so the heap stays small.
	// The Docker image sets GOGC=25 too; an explicit GOGC in the environment
	// always wins over this default. At 25 the heap goal is live*1.25
	// instead of live*1.5, which trims retained heap on allocation-heavy
	// paths for a small GC CPU cost.
	if os.Getenv("GOGC") == "" {
		debug.SetGCPercent(25)
	}
	parsed, err := parseCLIArgs(os.Args[1:])
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n\n", err)
		printCLIUsage()
		os.Exit(2)
	}
	if parsed.Help {
		printCLIUsage()
		os.Exit(0)
	}

	// Dispatch config subcommand before loading the full server
	if parsed.Command == "config" {
		handleConfigCommand(parsed.CommandArgs, parsed.ConfigPath)
		return
	}

	cfgPath := parsed.ConfigPath
	if err := config.LoadConfig(cfgPath); err != nil {
		log.Fatalf("failed to load config: %v", err)
	}
	cfg := config.Get()

	if err := security.ValidateProductionReadiness(); err != nil {
		slog.Error("security validation failed", "error", err)
		fmt.Fprintf(os.Stderr, "\nFor local development, run with: SOL_INSECURE_DEV=true ./bin/sol serve --config ./configs/sol.yaml\n")
		os.Exit(1)
	}

	// Check if we need to rollback from a failed update
	serverURL := fmt.Sprintf("http://%s:%d", cfg.Server.Host, cfg.Server.Port)
	if rolledBack, err := system.VerifyAndUpdate(serverURL); err != nil {
		slog.Error("Post-update verification failed", "error", err)
	} else if rolledBack {
		slog.Info("System rolled back to previous version due to health check failure")
		fmt.Fprintf(os.Stderr, "\n⚠️  Update failed - rolled back to previous version\n")
		fmt.Fprintf(os.Stderr, "Check logs for details. Automatic rollback completed.\n\n")
	}

	logger.Init(cfg.Logging)
	defer logger.Close()

	if err := ensureSecrets(cfgPath); err != nil {
		slog.Error("failed to initialize secrets", "error", err)
		os.Exit(1)
	}
	// Refuse weak secrets before opening the database or starting background work.
	if err := ensureStrongCSRFSecret(cfg); err != nil {
		slog.Error(err.Error())
		os.Exit(1)
	}

	db, err := database.Open(cfg.Database.Path)
	if err != nil {
		slog.Error("failed to open database", "error", err)
		os.Exit(1)
	}
	defer db.Close()

	if err := db.Migrate(); err != nil {
		slog.Error("database migration failed", "error", err)
		os.Exit(1)
	}

	// Clean up stale safety-net backup files from previous interrupted operations.
	if err := db.CleanupStaleBackups(); err != nil {
		slog.Warn("failed to cleanup stale database backups", "error", err)
	}

	// Initialize settings service and load DB-backed settings into memory.
	// On first run (empty table), seed from YAML config values.
	settingsService := settings.NewService(db.SQL())
	settingsRepo := settingsService.Repository()
	isEmpty, err := settingsRepo.IsEmpty()
	if err != nil {
		slog.Warn("failed to check settings table", "error", err)
	}
	if isEmpty {
		if err := settingsRepo.SeedFromConfig(); err != nil {
			slog.Warn("failed to seed settings from config", "error", err)
		}
	}
	if err := settingsRepo.LoadIntoConfig(); err != nil {
		slog.Warn("failed to load settings from database", "error", err)
	}

	runtimeClient, err := podman.NewClient(cfg.Runtime)
	if err != nil {
		slog.Error("failed to initialize container runtime", "error", err)
		os.Exit(1)
	}

	runtimeAdapter := podman.NewRuntimeAdapter(runtimeClient)
	monitor := monitoring.NewMonitor(db, runtimeAdapter, cfg.Apps.DataPath)
	monitor.Start()
	defer monitor.Stop()

	// Clean up leaked restic password temp files from previous crashes.
	restic.CleanupLeakedPasswordFiles()

	backupBase := filepath.Join(cfg.Apps.DataPath, "backups")
	backupService := storage.NewBackupService(db, runtimeClient, backupBase, cfg.Apps.DataPath)
	backupService.SetServerSecret(cfg.Auth.JWTSecret)

	if cfg.Auth.OffsiteEncryptionKey == "" {
		slog.Error("auth.offsite_encryption_key is not set — offsite backup credentials cannot be encrypted. Set SOL_AUTH_OFFSITE_ENCRYPTION_KEY or auth.offsite_encryption_key in config")
		os.Exit(1)
	}
	if cfg.Auth.OffsiteEncryptionKey == cfg.Auth.CSRFSecret {
		slog.Error("auth.offsite_encryption_key cannot be the same as auth.csrf_secret for security reasons.")
		os.Exit(1)
	}
	backupService.SetEncryptionKey(cfg.Auth.OffsiteEncryptionKey)

	// Clean up ghost database backup records from previous "Save DB" downloads.
	if err := backupService.CleanupGhostDatabaseBackups(context.Background()); err != nil {
		slog.Warn("failed to cleanup ghost database backups", "error", err)
	}

	caddyManager := network.NewCaddyManager(db, network.CaddyConfig{
		Mode:          cfg.Network.Caddy.Mode,
		AdminAPI:      cfg.Network.Caddy.AdminAPI,
		ConfigPath:    cfg.Network.Caddy.ConfigPath,
		CertsPath:     cfg.Network.Caddy.CertsPath,
		DefaultDomain: cfg.Network.Caddy.DefaultDomain,
		Email:         cfg.Network.Caddy.Email,
		AutoHTTPS:     cfg.Network.Caddy.AutoHTTPS,
		Reload: network.CaddyReloadConfig{
			Retries:        cfg.Network.Caddy.Reload.Retries,
			BackoffMin:     cfg.Network.Caddy.Reload.BackoffMin,
			BackoffMax:     cfg.Network.Caddy.Reload.BackoffMax,
			JitterFraction: cfg.Network.Caddy.Reload.JitterFraction,
			AttemptTimeout: cfg.Network.Caddy.Reload.AttemptTimeout,
		},
		Logging: network.CaddyLoggingConfig{
			Output: cfg.Network.Caddy.Logging.Output,
			File:   cfg.Network.Caddy.Logging.File,
			Format: cfg.Network.Caddy.Logging.Format,
			Level:  cfg.Network.Caddy.Logging.Level,
		},
		AuthPort: cfg.Server.Port,
	})
	if caddyManager != nil {
		if err := caddyManager.Initialize(context.Background()); err != nil {
			slog.Warn("caddy initialization failed", "error", err)
		}
	}

	// Initialize ACME manager — single shared instance, also passed to the API
	// server (ServerConfig.ACMEManager) so background jobs and HTTP handlers use
	// the same config and never drift on Auto/External settings.
	acmeManager := network.NewACMEManager(cfg.Network.Caddy.AdminAPI, cfg.Network.Caddy.ConfigPath).
		WithAuto(cfg.Network.Caddy.AutoHTTPS)

	ext := cfg.Network.ACME.External
	extCfg := network.ExternalACMEConfig{
		Enabled:        ext.Enabled,
		UsePodman:      ext.UsePodman,
		ContainerImage: ext.ContainerImage,
		DataPath:       ext.DataPath,
		DNSProvider:    ext.DNSProvider,
		DNSEnv:         ext.DNSEnv,
		Email:          ext.Email,
		Staging:        ext.Staging,
		CADirURL:       ext.CADirURL,
		KeyType:        ext.KeyType,
		CertsPath:      ext.CertsPath,
	}
	// Default cert destination to Caddy's configured cert dir if unset.
	if extCfg.CertsPath == "" && caddyManager != nil {
		extCfg.CertsPath = caddyManager.Config().CertsPath
	}
	// Default email to Caddy email if unset.
	if extCfg.Email == "" && caddyManager != nil {
		extCfg.Email = caddyManager.Config().Email
	}
	acmeManager = acmeManager.WithExternal(extCfg)

	if extCfg.Enabled {
		// Validate external ACME configuration (after Caddy defaults applied).
		if extCfg.Email == "" {
			slog.Warn("external ACME enabled but no email configured")
		}
		if extCfg.DataPath == "" {
			slog.Warn("external ACME enabled but no data_path configured - using default")
		}
		if extCfg.CertsPath == "" {
			slog.Warn("external ACME enabled but no certs_path configured")
		}
		if extCfg.DNSProvider == "" {
			slog.Warn("external ACME enabled but no DNS provider configured")
		}
	}

	// Initialize and start job queue
	jobQueue := jobqueue.NewQueue(jobqueue.QueueConfig{
		DB: db,
	})

	// Register job handlers
	issuanceHandler := network.NewIssuanceHandler(acmeManager, caddyManager)
	renewalHandler := network.NewRenewalHandler(acmeManager, caddyManager)
	validationHandler := network.NewValidationHandler()
	revocationHandler := network.NewRevocationHandler(acmeManager, caddyManager)

	if err := jobQueue.RegisterHandler(issuanceHandler, jobqueue.HandlerConfig{WorkerCount: 3, QueueSize: 200}); err != nil {
		slog.Error("failed to register issuance handler", "error", err)
		os.Exit(1)
	}
	if err := jobQueue.RegisterHandler(renewalHandler, jobqueue.HandlerConfig{WorkerCount: 2, QueueSize: 100}); err != nil {
		slog.Error("failed to register renewal handler", "error", err)
		os.Exit(1)
	}
	if err := jobQueue.RegisterHandler(validationHandler, jobqueue.HandlerConfig{WorkerCount: 2, QueueSize: 50}); err != nil {
		slog.Error("failed to register validation handler", "error", err)
		os.Exit(1)
	}
	if err := jobQueue.RegisterHandler(revocationHandler, jobqueue.HandlerConfig{WorkerCount: 1, QueueSize: 20}); err != nil {
		slog.Error("failed to register revocation handler", "error", err)
		os.Exit(1)
	}

	if err := jobQueue.Start(); err != nil {
		slog.Error("failed to start job queue", "error", err)
		os.Exit(1)
	}
	defer jobQueue.Stop()

	// Initialize and start renewal scheduler
	renewalScheduler := network.NewRenewalScheduler(jobQueue, caddyManager, network.DefaultRenewalSchedulerConfig())
	renewalScheduler.Start()
	defer renewalScheduler.Stop()

	// Ensure apps data directory exists with correct permissions before app manager init
	appsDataDir := cfg.Apps.DataPath
	if err := os.MkdirAll(appsDataDir, 0755); err != nil {
		slog.Warn("failed to create apps data directory, continuing anyway", "path", appsDataDir, "error", err)
	} else if err := os.Chmod(appsDataDir, 0755); err != nil {
		slog.Warn("failed to fix apps data directory permissions", "path", appsDataDir, "error", err)
	}

	appManager, err := apps.NewManager(
		cfg.Apps.CatalogPath,
		cfg.Apps.DataPath,
		runtimeAdapter,
		db,
		monitor,
		backupService,
		caddyManager, // NEW: Pass CaddyManager for route creation
	)
	if err != nil {
		slog.Error("failed to initialize app manager", "error", err)
		os.Exit(1)
	}

	// Wire repo-based app catalog: clone/pull configured git repos and
	// merge their apps into the catalog. The RepoSet runs a background
	// pull loop so the catalog stays current without restarts.
	if len(cfg.Apps.Repos) > 0 {
		interval := 6 * time.Hour
		if d, err := time.ParseDuration(cfg.Apps.RepoPullInterval); err == nil && d > 0 {
			interval = d
		}
		repoBasePath := filepath.Join(appsDataDir, "repos")
		if err := os.MkdirAll(repoBasePath, 0750); err != nil {
			slog.Warn("failed to create repos directory, continuing with local catalog only", "path", repoBasePath, "error", err)
		} else {
			repoSet, err := apps.NewRepoSet(slog.Default().With("component", "repo-set"), cfg.Apps.Repos, repoBasePath, interval)
			if err != nil {
				slog.Warn("failed to initialize repo set, continuing with local catalog only", "error", err)
			} else {
				appManager.SetRepoSet(repoSet)
				repoSet.SetCatalogRefreshCallback(handlersapps.ClearIconCache)
				if err := repoSet.Start(context.Background()); err != nil {
					slog.Warn("failed to start repo set background pull", "error", err)
				}
				defer repoSet.Stop()
			}
		}
	}

	appManager.Start(context.Background())
	defer appManager.Stop()

	settingsService.OnChange(func(changedKeys []string) {
		go appManager.PropagateServerContext(context.Background(), changedKeys)
	})

	// CaddyManager: propagate caddy settings changes live
	if caddyManager != nil {
		settingsService.OnChange(func(changedKeys []string) {
			for _, k := range changedKeys {
				if strings.HasPrefix(k, "network.caddy.") {
					cfg := config.Get()
					if err := caddyManager.UpdateDefaults(cfg.Network.Caddy.DefaultDomain, cfg.Network.Caddy.Email, cfg.Network.Caddy.AutoHTTPS); err != nil {
						slog.Warn("OnChange: failed to update Caddy defaults", "error", err)
					}
					if err := caddyManager.SetMode(cfg.Network.Caddy.Mode); err != nil {
						slog.Warn("OnChange: failed to update Caddy mode", "error", err)
					}
					break
				}
			}
		})
	}

	authService := auth.NewService(db, cfg.Auth.JWTSecret, slog.Default())

	setupService := setup.NewService(db)
	// A restore swaps setup_state underneath the cached answer; invalidate it
	// before any request can be served against the restored database.
	db.OnReplace(setupService.InvalidateCompletion)
	setupService.SetupCodePath = setup.DefaultSetupCodePath
	if state, err := setupService.Ensure(context.Background()); err == nil && state.Status != setup.StatusComplete {
		if state.Nonce != "" {
			slog.Info("Setup code. Enter this code in the web setup to continue from another device.", "code", state.Nonce)
		}
	}
	auditService := audit.NewService(db)

	emailSender, _ := email.NewSender()
	notifyService := notify.NewService(authService, emailSender)

	// MFA: wire the TOTP at-rest encryption key (fail-closed if unset) + the
	// email-OTP sender (adapted to the api.EmailSender interface). WebAuthn is
	// wired separately once the verifier is constructed (nil-safe until then).
	authService.SetMFATOTPEncryptionKey(cfg.Auth.MFA.TOTPEncryptionKey)
	var mfaEmail api.EmailSender
	if emailSender != nil {
		mfaEmail = mfaOTPSender{emailSender}
	}

	// WebAuthn (passkeys + security keys): construct the verifier from config;
	// nil-safe — if RPID/Origins are unset or construction fails, skip wiring so
	// webauthn methods return ErrMFAVerifierUnavailable (no crash). Non-https dev
	// usually has no origins set, so this stays nil there.
	if wc := cfg.Auth.MFA.WebAuthn; wc.RPID != "" && len(wc.Origins) > 0 {
		timeout := 60 * time.Second
		if d, err := time.ParseDuration(wc.Timeout); err == nil && d > 0 {
			timeout = d
		}
		if v, err := webauthn.New(webauthn.Config{
			RPID:          wc.RPID,
			RPDisplayName: wc.RPDisplayName,
			Origins:       wc.Origins,
			Timeout:       timeout,
		}); err != nil {
			slog.Warn("webauthn verifier disabled", "error", err)
		} else {
			authService.SetWebAuthnVerifier(v)
			slog.Info("webauthn mfa enabled", "rp_id", wc.RPID)
		}
	} else {
		slog.Info("webauthn mfa not configured (auth.webauthn.rp_id/origins unset); passkeys/security keys unavailable")
	}

	sysChecker := system.NewUpdateChecker(cfg.Updates)
	sysChecker.SetStateStore(settingsRepo)
	settingsService.OnChange(func(changedKeys []string) {
		if slices.Contains(changedKeys, "updates.channel") {
			if err := sysChecker.SetChannel(config.Get().Updates.Channel); err != nil {
				slog.Warn("could not switch update channel", "error", err)
			}
		}
	})
	restartCh := make(chan system.RestartSignal, 1)
	sysChecker.SetRestartChannel(restartCh)
	scheduler := jobs.NewScheduler(appManager, sysChecker, notifyService, handlerssystem.Version)
	scheduler.SetBackupService(backupService)
	scheduler.Start()
	defer scheduler.Stop()

	connectClient := connect.NewClientFromEnv()
	connectChecker := connect.NewEntitlementChecker(connectClient)
	connectChecker.Refresh()

	// OIDC Provider: Sol acts as an OIDC Identity Provider for apps
	// with access_model = "internal". The issuer URL is derived from the
	// Caddy default domain (or localhost in dev).
	issuerURL := fmt.Sprintf("http://%s:%d", cfg.Server.Host, cfg.Server.Port)
	if d := cfg.Network.Caddy.DefaultDomain; d != "" {
		issuerURL = "https://" + d
	}
	oidcStorage := oidc.NewStorageWithAuthService(db, authService, cfg.Auth.OffsiteEncryptionKey, slog.Default())
	oidcHandler, err := oidc.NewProvider(oidcStorage, issuerURL, slog.Default())
	if err != nil {
		slog.Warn("failed to initialize OIDC provider", "error", err)
	}
	oidcAdminHandler := handlersauth.NewOIDCHandler(db, appManager, authService, issuerURL, slog.Default())
	// Wire OIDC auto-provisioning for internal-access apps during install.
	appManager.SetOIDCProvisioner(func(instanceID, appName, redirectPath string) (string, string, string, error) {
		redirectURIs := []string{fmt.Sprintf("https://%s%s", appName, redirectPath)}
		cid, secret, err := handlersauth.ProvisionOIDCClient(db, instanceID, appName, redirectURIs, issuerURL, slog.Default())
		return cid, secret, issuerURL, err
	})

	// Wire route registrar: when apps get domain routes, register the public
	// hostname with Connect's tunnel (DNS CNAME + ingress + auto cert).
	// Only active when Connect is connected with a tunnel.
	appManager.SetRouteRegistrar(func(hostname string) error {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := connectClient.RegisterRoute(ctx, hostname); err != nil {
			return fmt.Errorf("could not register %s with Connect: %w", hostname, err)
		}
		return nil
	})
	appManager.SetRouteUnregistrar(func(hostname string) error {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := connectClient.UnregisterRoute(ctx, hostname); err != nil {
			return fmt.Errorf("could not unregister %s with Connect: %w", hostname, err)
		}
		return nil
	})

	// Re-run backend/route rebuild now that the route registrar is wired —
	// NewManager already rebuilt at construction, but routeRegistrar was nil
	// then, so apps with persisted domain config never registered their
	// public hostname with Connect's tunnel. Doing it again here registers
	// them (DNS CNAME + tunnel ingress) and recreates any missing routes.
	appManager.RebuildBackends(context.Background())

	// Heal apps that were installed (or last configured) under an older
	// Connect subdomain: rewrite their persisted domain config and re-register
	// their public hostname with Connect's tunnel so they follow the current
	// default domain. Handles the case where the domain changed while the
	// device was offline or before route migration existed.
	if caddyManager != nil {
		if err := appManager.ReconcileConnectDomains(context.Background(), caddyManager.Config().DefaultDomain); err != nil {
			slog.Warn("startup Connect domain reconciliation failed", "error", err)
		}
	}

	// When the default domain changes (e.g. a Connect subdomain move), Caddy
	// migrates the routes table itself; this hook tells the apps manager to
	// rewrite each app's persisted domain config and re-register its public
	// hostname with Connect's tunnel so apps keep working without reinstall.
	if caddyManager != nil {
		caddyManager.SetOnDefaultDomainChanged(func(oldDomain, newDomain string) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			if err := appManager.MigrateAppDomains(ctx, oldDomain, newDomain); err != nil {
				slog.Warn("default domain changed but app migration failed", "old", oldDomain, "new", newDomain, "error", err)
			}
		})
	}

	// Start local SMTP relay — apps send to localhost, the relay forwards
	// to the configured upstream (Connect SMTP or user-configured SMTP).
	// SOL_SMTP_RELAY_DISABLED lets local/test servers avoid binding the SMTP port.
	if os.Getenv("SOL_SMTP_RELAY_DISABLED") != "true" {
		smtpRelay := email.NewRelay()
		if err := smtpRelay.Start(); err != nil {
			slog.Warn("failed to start SMTP relay, apps will not be able to send email", "error", err)
		} else {
			defer smtpRelay.Stop()
		}
	} else {
		slog.Info("local SMTP relay disabled by environment")
	}
	server := api.NewServer(api.ServerConfig{
		Host:             cfg.Server.Host,
		Port:             cfg.Server.Port,
		DevMode:          cfg.Server.Mode == "development" || os.Getenv("SOL_INSECURE_DEV") == "true",
		DB:               db,
		AppManager:       appManager,
		AuthService:      authService,
		Monitor:          monitor,
		BackupService:    backupService,
		RuntimeClient:    runtimeClient,
		CaddyManager:     caddyManager,
		ACMEManager:      acmeManager,
		SetupService:     setupService,
		SysChecker:       sysChecker,
		AuditService:     auditService,
		SettingsService:  settingsService,
		ConnectClient:    connectClient,
		ConnectChecker:   connectChecker,
		EmailSender:      mfaEmail,
		OIDCHandler:      oidcHandler,
		OIDCAdminHandler: oidcAdminHandler,
	}).WithJobQueue(jobQueue)

	// Rebuild the email sender when SMTP settings change at runtime (Connect
	// provisioning writes smtp.* during activation; admin edits in Settings).
	// Without this, email MFA + invites + notifications stay stuck at their
	// startup state until a restart.
	settingsService.OnChange(func(changedKeys []string) {
		for _, k := range changedKeys {
			if strings.HasPrefix(k, "smtp.") {
				sender, _ := email.NewSender()
				var es api.EmailSender
				if sender != nil {
					es = mfaOTPSender{sender}
				}
				server.SetEmailSender(es)
				notifyService.SetSender(sender)
				slog.Info("email sender reconfigured from settings", "configured", sender != nil)
				break
			}
		}
	})

	var setupPortal *wifi.SetupPortal
	if !setupService.IsComplete(context.Background()) {
		wifiProvider := wifi.Auto()
		st, _ := wifiProvider.Status()
		if !wifi.EthernetConnected() && !st.Connected {
			if iface := wifi.FindWirelessInterface(); iface != "" {
				nets, _ := wifiProvider.Scan()
				runDir := filepath.Join(filepath.Dir(cfg.Database.Path), "run")
				portal := wifi.NewSetupPortal(iface, runDir)
				portal.SetCache(nets)
				if err := portal.Start(); err != nil {
					slog.Warn("setup hotspot unavailable", "error", err)
				} else {
					setupPortal = portal
					wifi.SetActivePortal(portal)
					slog.Info("setup hotspot active", "ssid", wifi.SetupSSID)
					go func() {
						ticker := time.NewTicker(30 * time.Second)
						defer ticker.Stop()
						for range ticker.C {
							st, _ := wifiProvider.Status()
							if setupService.IsComplete(context.Background()) || wifi.EthernetConnected() || st.Connected {
								_ = portal.Stop()
								wifi.SetActivePortal(nil)
								slog.Info("setup hotspot stopped")
								return
							}
						}
					}()
				}
			}
		}
	}

	errCh := make(chan error, 1)
	go func() {
		if err := server.Start(); err != nil {
			errCh <- err
		}
	}()

	appManager.StartInstalledApps(context.Background())
	appManager.RefreshMetrics(context.Background())

	// Hand startup's transient heap (migrations, catalog load) back to the
	// OS instead of idling on it: what remains resident is the live heap.
	debug.FreeOSMemory()

	var mdnsService *network.MDNSService
	if cfg.Network.MDNS.Enabled {
		mdnsPort := cfg.Server.Port
		if cfg.Network.Caddy.Mode == "enabled" {
			mdnsPort = 80
		}
		mdnsService = network.NewMDNSService(cfg.Server.Host, mdnsPort)
		if err := mdnsService.Start(); err != nil {
			slog.Warn("failed to start mDNS advertisement", "error", err)
		}
	}

	// Graceful shutdown on SIGINT/SIGTERM
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case sig := <-sigCh:
		slog.Info("shutdown signal received", "signal", sig.String())
	case err := <-errCh:
		if err != nil {
			slog.Error("server error", "error", err)
		}
	case <-restartCh:
		slog.Info("restart signal received from update system")
		// Perform graceful shutdown before restart
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
		_ = runtimeClient.Close()
		if mdnsService != nil {
			mdnsService.Stop()
		}
		if setupPortal != nil {
			_ = setupPortal.Stop()
		}

		// Re-execute the current binary
		execPath, _ := os.Executable()
		slog.Info("Restarting application", "path", execPath)
		if err := syscall.Exec(execPath, os.Args, os.Environ()); err != nil {
			slog.Error("Failed to restart", "error", err)
			os.Exit(1)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = server.Shutdown(ctx)
	if mdnsService != nil {
		mdnsService.Stop()
	}
	if setupPortal != nil {
		_ = setupPortal.Stop()
	}
	_ = runtimeClient.Close()
}

// ensureStrongCSRFSecret refuses a CSRF secret too short to sign tokens with.
// It runs after ensureSecrets, so a secret Sol generated itself always passes.
func ensureStrongCSRFSecret(cfg *config.Config) error {
	if err := security.ValidateCSRFSecret(cfg.Auth.CSRFSecret); err != nil {
		return fmt.Errorf(
			"auth.csrf_secret is too weak — every request that changes something is signed with it. Set SOL_AUTH_CSRF_SECRET or auth.csrf_secret in config to a random value of at least 32 bytes (openssl rand -hex 32): %w",
			err,
		)
	}
	return nil
}

// ensureSecrets autogenerates JWT/CSRF/offsite-encryption secrets if missing and persists them.
func ensureSecrets(cfgPath string) error {
	cfg := config.Get()
	missingJWT := cfg.Auth.JWTSecret == ""
	missingCSRF := cfg.Auth.CSRFSecret == ""
	missingOffsite := cfg.Auth.OffsiteEncryptionKey == ""
	missingTOTPKey := cfg.Auth.MFA.TOTPEncryptionKey == ""
	if !missingJWT && !missingCSRF && !missingOffsite && !missingTOTPKey {
		return nil
	}

	// Policy:
	// - Secrets may come from env or config (already loaded).
	// - If secrets are missing at startup, we will generate them and persist to config.
	// - If the config path is not writable, fail fast with a clear remediation.
	if cfgPath == "" {
		return fmt.Errorf(
			"missing required secrets and no config path was provided to persist generated secrets; set env vars SOL_AUTH_JWT_SECRET, SOL_AUTH_CSRF_SECRET, and SOL_AUTH_OFFSITE_ENCRYPTION_KEY (recommended for read-only configs) or run with a writable --config path",
		)
	}
	writable, err := config.IsWritableFilePath(cfgPath)
	if err != nil {
		return fmt.Errorf("checking config writability for %q: %w", cfgPath, err)
	}
	if !writable {
		return fmt.Errorf(
			"missing required secrets but config file is not writable (%q). Provide secrets via env (SOL_AUTH_JWT_SECRET, SOL_AUTH_CSRF_SECRET, SOL_AUTH_OFFSITE_ENCRYPTION_KEY) or make the config path writable",
			cfgPath,
		)
	}

	updated := false
	if missingJWT {
		secret, err := auth.GenerateSecureKey(32)
		if err != nil {
			return fmt.Errorf("generate jwt secret: %w", err)
		}
		cfg.Auth.JWTSecret = secret
		updated = true
	}
	if missingCSRF {
		secret, err := auth.GenerateSecureKey(32)
		if err != nil {
			return fmt.Errorf("generate csrf secret: %w", err)
		}
		cfg.Auth.CSRFSecret = secret
		updated = true
	}
	if missingOffsite {
		secret, err := auth.GenerateSecureKey(32)
		if err != nil {
			return fmt.Errorf("generate offsite encryption key: %w", err)
		}
		cfg.Auth.OffsiteEncryptionKey = secret
		updated = true
	}
	if missingTOTPKey {
		// AES-GCM key for TOTP-secret-at-rest. Must be stable across restarts or
		// enrolled TOTP methods can't be decrypted (softlock), so persist it.
		secret, err := auth.GenerateSecureKey(32)
		if err != nil {
			return fmt.Errorf("generate totp encryption key: %w", err)
		}
		cfg.Auth.MFA.TOTPEncryptionKey = secret
		updated = true
	}

	if !updated {
		return nil
	}
	if err := config.SaveConfig(cfgPath); err != nil {
		return fmt.Errorf("persisting generated secrets: %w", err)
	}
	slog.Info("generated missing secrets and updated config")
	return nil
}
