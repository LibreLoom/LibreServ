# Luna feature matrix

Final image: `luna-feature-matrix.png` (2560 x 1920, black background).

- `index.html` is the editable source (1280 x 960, rendered at 2x).
- `render.mjs` renders the PNG with Playwright: `node luna/marketing/feature-matrix/render.mjs`.

## What the rows cover

Every capability row is a feature Luna ships: a one-time price for local storage, exFAT drives served as-is, add-on storage, local-first/offline operation, opt-in Luna Connect, open source code, recovery-phrase-encrypted optional cloud backup, second-drive backups, spinning hard-drive health checks, password/expiry share links, and forms with logic, Stripe payments, and local answers.

Partial marks are used where a competitor offers a capability only with conditions: offline copies, provider-held encryption keys on personal accounts, plan-dependent link controls, and cloud forms without native payments.

The six antifeatures are things Luna does not have: subscription lockout, inactivity/over-quota deletion, an AI assistant in the file UI, preinstallation on existing devices, a shared storage allowance with photos and mail, and revisable terms.

## Sources checked December 2026

Luna:

- `luna/README.md`: $49 file box, local-first, no subscription, drives served as-is.
- `luna/AGENTS.md`: Luna Connect off by default; $8/TB/month cloud backup.
- `luna/docs/backups/SPEC.md`: drive backups every 30 minutes, versions, cloud backup sealed to recovery phrases.
- `luna/docs/drive-format/plan.md`: exFAT default, LUKS2 + ext4 optional.
- `luna/crates/lunad/src/drives/smart.rs`: SMART health checks cover traditional spinning hard drives only (temperature, bad sectors, self-check, logged errors).
- `luna/connect/internal/api/handlers/price_copy.go` and `luna/connect/README.md`: $8/TB/month on monthly average storage, $3 monthly minimum once used, $0.01/GB egress over 3x stored amount.
- `luna/web/src/components/files/forms/`: form logic, Stripe payment question, local answers.
- `luna/crates/lunad/src/api/access/access_admin.rs`: link passwords and expiry.

Google Drive:

- Google One plans: https://one.google.com/about/plans
- Storage quota and over-quota rules: https://support.google.com/drive/answer/9312312
- Inactive account policy: https://support.google.com/accounts/answer/12418290
- Offline access: https://support.google.com/drive/answer/2375012
- Share-link controls and expiry (named collaborators on eligible plans; no public-link password/expiry): https://support.google.com/drive/answer/2494822
- Client-side encryption availability: https://knowledge.workspace.google.com/admin/security/protect-your-organizations-data-with-cse
- Gemini in Drive plans: https://support.google.com/drive/answer/13952129
- Forms payments require third-party add-ons: https://workspace.google.com/marketplace/app/payable_forms/353824655747

Microsoft OneDrive:

- Plans and pricing: https://www.microsoft.com/en-us/microsoft-365/onedrive/onedrive-plans-and-pricing
- Storage quotas, over-quota freeze and deletion: https://support.microsoft.com/en-us/onedrive/microsoft-storage-quotas
- Microsoft storage FAQ (5 GB includes Outlook.com attachments; 15 GB mailbox allowance is separate): https://support.microsoft.com/en-us/onedrive/microsoft-storage-faqs
- Inactivity deletion: https://support.microsoft.com/en-us/onedrive/why-did-i-get-a-message-saying-my-files-will-be-erased
- Offline files (Files On-Demand): https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-windows
- Copilot in OneDrive (Microsoft 365 Personal/Family, owner only on Family): https://support.microsoft.com/en-us/onedrive/frequently-asked-questions-about-copilot-in-onedrive
- Share-link password and expiry (paid Microsoft 365 plans): https://support.microsoft.com/en-us/onedrive/share-files-and-folders-in-microsoft-onedrive
- Microsoft Forms can be created from OneDrive, with responses synced to an Excel file in OneDrive: https://techcommunity.microsoft.com/blog/microsoftformsblog/new-data-sync-solution-is-now-supported-in-forms-created-from-sharepoint-onedriv/4284463
- Microsoft Forms branching logic and no native payment field: https://learn.microsoft.com/en-us/office365/servicedescriptions/microsoft-forms-service-description
- Provider-managed encryption / Personal Vault: https://support.microsoft.com/en-us/onedrive/protect-your-onedrive-files-in-personal-vault
- OneDrive preinstalled on Windows 10 and later: https://learn.microsoft.com/en-us/sharepoint/deploy-intune
