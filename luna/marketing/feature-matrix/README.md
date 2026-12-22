# Luna feature matrix

Final image: `luna-feature-matrix.png` (2560 x 1440, 16:9, black background).

- `index.html` is the editable source (1280 x 720, rendered at 2x).
- `render.mjs` renders the PNG with Playwright: `node luna/marketing/feature-matrix/render.mjs`.

## Rows

Six capabilities Luna ships:

1. One-time price, no storage subscription.
2. Files live on a drive you own (exFAT by default; add drives as storage grows).
3. Works offline, with no cloud account.
4. Optional cloud backup the provider cannot unlock (recovery phrase; encrypted packs).
5. Share links with a password and expiry date.
6. Open source, top to bottom.

Three antifeatures Luna does not have:

7. Files can be deleted for inactivity or over quota.
8. An AI assistant you did not ask for.
9. Preinstalled on devices you already own.

## Sources checked December 2026

Luna:

- `luna/README.md`: $49 file box, local-first, no subscription, drives served as-is.
- `luna/AGENTS.md` and `luna/connect/README.md`: Luna Connect off by default; cloud backup $8/TB/month on monthly average storage, $3 monthly minimum once used, $0.01/GB egress beyond 3x stored amount.
- `luna/docs/drive-format/plan.md`: exFAT default, LUKS2 + ext4 optional.
- `luna/docs/backups/SPEC.md` and `luna/docs/backups/ARCHIVE_MODEL.md`: cloud backups sealed to users' recovery phrases; Connect cannot decrypt contents.
- `luna/crates/lunad/src/api/access/access_admin.rs` and `luna/web/src/components/share/CreateLinkModal.jsx`: link passwords and expiry.
- `LICENSE`: AGPL-3.0; `luna/web/src/lib/openSourceLicenses.js` lists the third-party open-source components.

Google Drive:

- Plans and pricing: https://one.google.com/about/plans
- Storage quota, over-quota rules, and deletion after 2 years over quota: https://support.google.com/drive/answer/9312312
- Inactive account and product content deletion after 2 years: https://support.google.com/accounts/answer/12418290
- Offline access (needs setup and, for Docs, Chrome/Edge): https://support.google.com/drive/answer/2375012
- Share links: no link password; access expiry applies to named people on eligible plans, not public links: https://support.google.com/drive/answer/2494822
- Client-side encryption is a Workspace enterprise feature, not a personal-account feature: https://knowledge.workspace.google.com/admin/security/protect-your-organizations-data-with-cse
- Gemini in Drive requires an eligible Google AI or Workspace plan: https://support.google.com/drive/answer/13952129

Microsoft OneDrive:

- Plans and pricing: https://www.microsoft.com/en-us/microsoft-365/onedrive/onedrive-plans-and-pricing
- Storage quotas; over quota goes read-only, freezes after 3 months, may be deleted after 6 months: https://support.microsoft.com/en-us/onedrive/microsoft-storage-quotas
- Inactivity deletion after two years: https://support.microsoft.com/en-us/onedrive/why-did-i-get-a-message-saying-my-files-will-be-erased
- Offline files via Files On-Demand and the signed-in sync app: https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-windows
- Link passwords and expiry require a paid Microsoft 365 plan: https://support.microsoft.com/en-us/onedrive/share-files-and-folders-in-microsoft-onedrive
- Copilot in OneDrive requires Microsoft 365 Personal or Family (owner only on Family) or a work Copilot licence: https://support.microsoft.com/en-us/onedrive/frequently-asked-questions-about-copilot-in-onedrive
- Provider-managed encryption; Personal Vault is a second sign-in, not client-side encryption: https://support.microsoft.com/en-us/onedrive/protect-your-onedrive-files-in-personal-vault
- Preinstalled on Windows 10 and later: https://learn.microsoft.com/en-us/sharepoint/deploy-intune
