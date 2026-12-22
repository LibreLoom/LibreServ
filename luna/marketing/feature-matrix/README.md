# Luna feature matrix

Final image: `luna-feature-matrix.png` (2560 x 1920, black background).

- `index.html` is the editable source (1280 x 960, rendered at 2x).
- `render.mjs` renders the PNG with Playwright: `node luna/marketing/feature-matrix/render.mjs`.

## What the rows cover

Every capability row is a feature Luna ships: a one-time price, local drives served as exFAT by default, add-on storage, local-first/offline operation, opt-in Luna Connect, open source code, recovery-phrase-encrypted optional cloud backup, second-drive backups, drive health checks, password/expiry share links, and forms with logic and Stripe payments.

The six antifeatures are things Luna does not have: subscription lockout, inactivity/over-quota deletion, an unrequested AI assistant, preinstallation on existing devices, a shared storage allowance with email/photos, and revisable terms.

## Sources checked December 2026

Luna:

- `luna/README.md` — $49 file box, local-first, no subscription, drives served as-is.
- `luna/AGENTS.md` — Luna Connect off by default; $8/TB/month cloud backup.
- `luna/docs/backups/SPEC.md` — drive backups every 30 minutes, versions, cloud backup sealed to recovery phrases.
- `luna/docs/drive-format/plan.md` — exFAT default, LUKS2 + ext4 optional.
- `luna/web/src/components/files/forms/` — form logic, Stripe payment question, local answers.
- `luna/crates/lunad/src/api/access/access_admin.rs` — link passwords and expiry.

Google Drive:

- Google One plans: https://one.google.com/about/plans
- Storage quota and over-quota rules: https://support.google.com/drive/answer/9312312
- Inactive account policy: https://support.google.com/accounts/answer/12418290
- Offline access: https://support.google.com/drive/answer/2375012
- Client-side encryption availability: https://knowledge.workspace.google.com/admin/security/protect-your-organizations-data-with-cse
- Gemini in Drive plans: https://support.google.com/drive/answer/13952129
- Forms payments require third-party add-ons: https://workspace.google.com/marketplace/app/payable_forms/353824655747

Microsoft OneDrive:

- Plans and pricing: https://www.microsoft.com/en-us/microsoft-365/onedrive/onedrive-plans-and-pricing
- Storage quotas, over-quota freeze and deletion: https://support.microsoft.com/en-us/onedrive/microsoft-storage-quotas
- Inactivity deletion: https://support.microsoft.com/en-us/onedrive/why-did-i-get-a-message-saying-my-files-will-be-erased
- Offline files (Files On-Demand): https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-windows
- Copilot in OneDrive: https://support.microsoft.com/en-us/onedrive/frequently-asked-questions-about-copilot-in-onedrive
- Share-link password and expiry (Microsoft 365 plans): https://support.microsoft.com/en-us/onedrive/share-files-and-folders-in-microsoft-onedrive
- Provider-managed encryption / Personal Vault: https://support.microsoft.com/en-us/onedrive/protect-your-onedrive-files-in-personal-vault
