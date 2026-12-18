package api

import (
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"io"
	"net/http"
	"os"
	"path"
	"strings"

	"github.com/go-chi/chi/v5"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/api/handlers"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/api/middleware"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/mail"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/store"
)

type Server struct {
	db     *database.DB
	router *chi.Mux
	deps   handlers.Deps
}

func NewServer(db *database.DB, objectStore store.Store) *Server {
	tunnel := providers.NewTunnelClient()
	dns := providers.NewDNSClient()
	// Dev-only mock when Cloudflare keys are missing. Production must set cloudflare.* in yaml.
	if !config.Cloudflare().Ready() && config.DevMode() {
		tunnel.MockMode = true
		dns.MockMode = true
	}
	s := &Server{
		db: db,
		deps: handlers.Deps{
			DB: db, Store: objectStore, Tunnel: tunnel, DNS: dns, Mail: mail.New(db),
		},
	}
	s.routes()
	return s
}

func (s *Server) Router() http.Handler { return s.router }

func (s *Server) ProcessRetention(now int64) {
	handlers.ProcessRetention(s.deps, now)
}

// SweepOrphanTunnels deletes Cloudflare tunnels that no Luna owns any more.
func (s *Server) SweepOrphanTunnels() { handlers.SweepOrphanTunnels(s.deps) }

func (s *Server) routes() {
	r := chi.NewRouter()
	r.Use(handlers.SecurityHeaders)

	r.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		// Soft drain for ZDU: deploy.sh touches LUNACONNECT_DRAIN_FILE so Caddy
		// marks this upstream unhealthy before the process is stopped.
		if p := os.Getenv("LUNACONNECT_DRAIN_FILE"); p != "" {
			if _, err := os.Stat(p); err == nil {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte("draining"))
				return
			}
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	dev := handlers.DeviceHandler{Deps: s.deps}
	acct := handlers.AccountHandler{Deps: s.deps}
	onb := handlers.OnboardingHandler{Deps: s.deps}
	adm := handlers.AdminAuthHandler{Deps: s.deps}
	console := handlers.AdminConsoleHandler{Deps: s.deps}
	prov := handlers.NewProvidersHandler(s.db)
	cloud := handlers.CloudReadHandler{Deps: s.deps}
	share := handlers.ShareLinkHandler{Deps: s.deps}
	priv := handlers.PrivateHandler{Deps: s.deps}

	r.Post("/api/v1/billing/webhook", http.MaxBytesHandler(http.HandlerFunc(acct.StripeWebhook), 65536).ServeHTTP)

	r.Group(func(r chi.Router) {
		r.Use(handlers.CSRF)
		r.Route("/api/v1", func(r chi.Router) {
			r.Group(func(r chi.Router) {
				r.Use(handlers.LimitJSONBody)
				r.Get("/config", acct.PublicConfig)
				r.Get("/domain/available", dev.Available)
				r.Post("/account/register", acct.Register)
				r.Post("/account/check-email", acct.CheckEmail)
				r.Post("/account/check-password", acct.CheckPassword)
				r.Post("/account/login", acct.Login)
				r.Post("/account/verify-email", acct.VerifyEmail)
				r.Post("/account/password-reset/request", acct.PasswordResetRequest)
				r.Post("/account/password-reset/confirm", acct.PasswordResetConfirm)
				r.Get("/share", share.Info)
				r.Get("/share/records/{kind}", share.Records)
				r.Get("/share/packs/{id}", share.Pack)
				r.Post("/share/private/challenge", priv.ShareChallenge)
				r.Post("/share/private/open", priv.ShareOpen)

				r.Post("/devices/pair/claim", dev.ClaimPair)
				r.Post("/devices/pair/cancel", dev.CancelPairClaim)
				r.Post("/token/refresh", dev.RefreshToken)

				r.Group(func(r chi.Router) {
					r.Use(dev.DeviceAuth)
					r.Get("/status", dev.Status)
					r.Post("/domain", dev.Domain)
					r.Post("/unregister", dev.Unregister)
				})

				r.Group(func(r chi.Router) {
					r.Use(acct.AccountAuth)
					r.Get("/account/me", acct.Me)
					r.Post("/account/logout", acct.Logout)
					r.Post("/account/logout-all", acct.LogoutAll)
					r.Post("/account/resend-verification", acct.ResendVerification)
					r.Get("/account/verification-status", acct.GetVerificationStatus)
					r.Post("/account/email", acct.UpdateEmail)
					r.Get("/account/step-up", acct.StepUpStatus)

					r.Group(func(r chi.Router) {
						r.Use(acct.RequireVerifiedEmail)
						r.Post("/account/step-up", acct.StepUpStart)
						r.Get("/billing/usage", acct.Usage)
						r.Post("/billing/checkout", acct.StartCheckout)
						r.Post("/billing/checkout/complete", acct.CompleteCheckout)
						r.Post("/billing/cancel", acct.CancelBilling)
						r.Get("/account/devices", acct.Devices)
						r.Get("/account/devices/{deviceID}/setup-readiness", acct.DeviceSetupReadiness)
						r.Get("/cloud/lunas", cloud.ListLunas)
						r.Get("/cloud/lunas/{lunaID}/packs/{id}", cloud.GetPack)
						r.Post("/cloud/lunas/{lunaID}/delete", cloud.DeleteLuna)
						r.Post("/devices/pair", dev.StartPair)
						r.Get("/devices/pair/{pairingID}", dev.PairStatus)
						r.Delete("/devices/pair/{pairingID}", dev.CancelPair)
						r.Delete("/devices/{deviceID}", dev.Unbind)
						r.Post("/devices/{deviceID}/revoke", dev.Revoke)
						r.Post("/devices/{deviceID}/recover", dev.Recover)
						r.Post("/devices/{deviceID}/reveal-device-token", dev.RevealDeviceToken)
						r.Post("/devices/{deviceID}/reopen-pairing", dev.ReopenPairing)
						r.Post("/devices/{deviceID}/domain", dev.SetDomain)
						r.Post("/devices/{deviceID}/regenerate-tunnel", dev.RegenerateTunnel)
						r.Get("/onboarding/status", onb.Status)
						r.Post("/onboarding/backups", onb.Backups)
						r.Post("/onboarding/progress", onb.SetOnboardingProgress)
						r.Post("/account/diy-token", onb.MintDIY)

						r.Group(func(r chi.Router) {
							r.Use(acct.RequireStepUp)
							r.Get("/cloud/lunas/{lunaID}/records/{kind}", cloud.ListRecords)
							r.Post("/cloud/lunas/{lunaID}/private/challenge", priv.Challenge)
							r.Post("/cloud/lunas/{lunaID}/private/open", priv.Open)
							r.Get("/cloud/share-links", share.List)
							r.Post("/cloud/share-links", share.Create)
							r.Delete("/cloud/share-links/{id}", share.Revoke)
						})
					})
				})
			})

			stor := handlers.StorageHandler{Deps: s.deps}
			r.Group(func(r chi.Router) {
				r.Use(dev.DeviceAuth)
				r.Put("/storage/packs/{id}", stor.PutPack)
				r.Get("/storage/packs/{id}", stor.GetPack)
				r.Delete("/storage/packs/{id}", stor.DeletePack)
				r.Put("/storage/records/{kind}/{name}", stor.PutRecord)
				r.Get("/storage/records/{kind}/{name}", stor.GetRecord)
				r.Delete("/storage/records/{kind}/{name}", stor.DeleteRecord)
				r.Get("/storage/records/{kind}", stor.ListRecords)
				r.Get("/storage/usage", stor.Usage)
				r.Post("/storage/luna-ids/{id}/signing-public", stor.SetSigningPublic)
				r.Post("/storage/share-links/revoke-user", stor.RevokeUserShareLinks)
			})
		})

		r.With(handlers.LimitJSONBody).Post("/admin/login", adm.Login)
		r.With(handlers.LimitJSONBody).Post("/admin/seed", adm.Seed)
		r.With(handlers.LimitJSONBody).Post("/admin/logout", adm.Logout)

		r.Group(func(r chi.Router) {
			// Browser navigation (Accept: text/html) to admin paths that match
			// API GET routes (e.g. /admin/providers) must serve the SPA on hard
			// refresh. fetch() sends Accept: */* or application/json and passes
			// through to AdminAuth.
			r.Use(middleware.SPAFallback(s.serveSPA))
			r.Use(handlers.AdminAuth(s.db))
			r.Get("/admin/me", adm.Me)
			r.With(handlers.LimitJSONBody).Post("/admin/2fa/setup", adm.Setup2FA)
			r.With(handlers.LimitJSONBody).Post("/admin/2fa/verify", adm.Verify2FA)
			r.With(handlers.LimitJSONBody).Post("/admin/password", adm.ChangePassword)
			r.Get("/admin/admins", adm.ListAdmins)
			r.With(handlers.LimitJSONBody).Post("/admin/admins", adm.CreateAdmin)
			r.Delete("/admin/admins/{adminID}", adm.DeleteAdmin)
			r.Get("/admin/stats", console.Stats)
			r.Get("/admin/devices", console.Devices)
			r.Get("/admin/devices/{deviceID}", console.GetDevice)
			r.With(handlers.LimitJSONBody).Post("/admin/devices/{deviceID}/regenerate-tunnel", console.RegenerateDeviceTunnel)
			r.With(handlers.LimitJSONBody).Post("/admin/devices/{deviceID}/domain", console.SetDeviceDomain)
			r.Get("/admin/accounts", console.Accounts)
			r.Get("/admin/accounts/{accountID}", console.GetAccount)
			r.With(handlers.LimitJSONBody).Post("/admin/accounts/{accountID}/credits", console.AddAccountCredit)
			r.Delete("/admin/accounts/{accountID}", console.DeleteAccount)
			r.Get("/admin/device-tokens", console.DeviceTokens)
			r.With(handlers.LimitJSONBody).Post("/admin/device-tokens/{tokenID}/reveal", console.RevealDeviceToken)
			r.Post("/admin/device-tokens", onb.AdminMint)
			r.With(handlers.LimitJSONBody).Post("/admin/device-tokens/bulk", onb.AdminMintBulk)
			r.Delete("/admin/device-tokens/{tokenID}", console.RevokeDeviceToken)
			r.Post("/admin/device-tokens/{tokenID}/unlink", console.UnlinkDeviceToken)
			r.Post("/admin/device-tokens/{tokenID}/purge", console.PurgeDeviceToken)
			r.Get("/admin/providers", prov.ListProviders)
			r.With(handlers.LimitJSONBody).Post("/admin/providers", prov.CreateProvider)
			r.With(handlers.LimitJSONBody).Put("/admin/providers/{id}", prov.UpdateProvider)
			r.Delete("/admin/providers/{id}", prov.DeleteProvider)
		})
	})

	s.mountWeb(r)
	s.router = r
}

func (s *Server) webDir() string {
	dir := config.C.Server.WebDir
	if dir == "" {
		dir = "web/dist"
	}
	return dir
}

func (s *Server) serveSPA(w http.ResponseWriter, req *http.Request) {
	dir := s.webDir()
	if _, err := os.Stat(dir); err != nil {
		http.NotFound(w, req)
		return
	}
	p := path.Join(dir, path.Clean(req.URL.Path))
	if st, err := os.Stat(p); err == nil && !st.IsDir() {
		http.FileServer(http.Dir(dir)).ServeHTTP(w, req)
		return
	}
	f, err := os.Open(path.Join(dir, "index.html"))
	if err != nil {
		http.NotFound(w, req)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = io.Copy(w, f)
}

func (s *Server) mountWeb(r *chi.Mux) {
	dir := s.webDir()
	if _, err := os.Stat(dir); err != nil {
		return
	}
	fs := http.FileServer(http.Dir(dir))
	r.Get("/*", func(w http.ResponseWriter, req *http.Request) {
		if strings.HasPrefix(req.URL.Path, "/api/") {
			http.NotFound(w, req)
			return
		}
		p := path.Join(dir, path.Clean(req.URL.Path))
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			fs.ServeHTTP(w, req)
			return
		}
		s.serveSPA(w, req)
	})
}
