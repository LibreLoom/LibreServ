package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/accounts"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/api"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/jobs"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/store"
)

var (
	version   = "dev"
	gitCommit = "unknown"
	buildTime = "unknown"
)

func main() {
	healthFlag := flag.Bool("health", false, "run health check against this process port and exit")
	flag.Parse()

	if *healthFlag {
		port := 8101
		if p := os.Getenv("LUNACONNECT_SERVER_PORT"); p != "" {
			fmt.Sscanf(p, "%d", &port)
		}
		client := &http.Client{Timeout: 3 * time.Second}
		resp, err := client.Get("http://" + net.JoinHostPort("127.0.0.1", strconv.Itoa(port)) + "/healthz")
		if err != nil {
			os.Exit(1)
		}
		resp.Body.Close()
		if resp.StatusCode != 200 {
			os.Exit(1)
		}
		os.Exit(0)
	}

	cfgPath := os.Getenv("LUNACONNECT_CONFIG")
	if cfgPath == "" {
		cfgPath = "configs/luna-connect.yaml"
	}
	if err := config.Load(cfgPath); err != nil && !os.IsNotExist(err) {
		slog.Error("config", "error", err)
		os.Exit(1)
	}
	if config.C.Server.Port == 0 {
		config.C.Server.Port = 8092
	}
	if config.C.Database.Path == "" {
		config.C.Database.Path = "dev/luna-connect.db"
	}
	if config.C.Database.Driver == "" {
		config.C.Database.Driver = "sqlite"
	}
	if config.C.DataDir == "" {
		config.C.DataDir = "dev/data"
	}
	if !config.DevMode() {
		if err := security.AtRestReady(); err != nil {
			slog.Error("server.at_rest_key is required in production", "error", err)
			os.Exit(1)
		}
	}

	db, err := database.OpenFromConfig(config.C.Database.Driver, config.C.Database.Path, config.C.Database.URL)
	if err != nil {
		slog.Error("db", "error", err)
		os.Exit(1)
	}
	defer db.Close()
	if err := database.Migrate(db); err != nil {
		slog.Error("migrate", "error", err)
		os.Exit(1)
	}
	providers.CaptureStripeBase()
	providers.SetStripeRuntimeDB(db)
	if err := providers.ApplyStripeFromDB(db); err != nil {
		slog.Warn("stripe provider overlay", "error", err)
	}
	providers.CaptureCloudflareBase()
	providers.SetCloudflareRuntimeDB(db)
	if err := providers.ApplyCloudflareFromDB(db); err != nil {
		slog.Warn("cloudflare provider overlay", "error", err)
	}
	if !config.Cloudflare().Ready() {
		if config.DevMode() {
			slog.Warn("cloudflare not configured — tunnels and DNS use mock mode (dev only)")
		} else {
			slog.Warn("cloudflare not configured — remote Luna addresses will not work until Cloudflare keys are set in Admin -> Connections or the config file")
		}
	}

	st, _, err := store.Open(db, config.C.Backup.Driver, config.C.DataDir)
	if err != nil {
		slog.Error("store", "error", err)
		os.Exit(1)
	}

	srv := api.NewServer(db, st)

	jobLeader := jobs.NewLeader(db)
	defer jobLeader.Close()
	jobLeader.LogStartup()

	if jobLeader.IsLeader() {
		go accounts.RunCleanupLoop(context.Background(), db, st)
		go accounts.RunPendingDeleteLoop(context.Background(), db, st)

		// Hourly: sample stored bytes for month-average billing (B2-style), then
		// report period-average storage + egress overage to Stripe meters. Reporting
		// also runs at startup, so restarts never skip a report, and hourly keeps the
		// last value before Stripe closes a bill (00:00 UTC on the 1st) fresh.
		go func() {
			t := time.NewTicker(1 * time.Hour)
			defer t.Stop()
			billing.ReportUsage(db)
			for range t.C {
				billing.ReportUsage(db)
			}
		}()

		// Hourly: delete Cloudflare tunnels no Luna owns any more.
		go func() {
			t := time.NewTicker(1 * time.Hour)
			defer t.Stop()
			srv.SweepOrphanTunnels()
			for range t.C {
				srv.SweepOrphanTunnels()
			}
		}()

		go func() {
			srv.ProcessRetention(time.Now().Unix())
			t := time.NewTicker(24 * time.Hour)
			defer t.Stop()
			for range t.C {
				srv.ProcessRetention(time.Now().Unix())
			}
		}()
	}
	bind := net.JoinHostPort(config.C.Server.Address, strconv.Itoa(config.C.Server.Port))
	httpServer := &http.Server{
		Addr:              bind,
		Handler:           srv.Router(),
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		slog.Info("luna connect starting", "addr", bind, "version", version, "commit", gitCommit, "built", buildTime)
		errCh <- httpServer.ListenAndServe()
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	select {
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			slog.Error("server", "error", err)
			os.Exit(1)
		}
	case <-sig:
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(ctx)
	}
}
