# Luna comparison matrix

## Outputs

- `luna-feature-matrix.png`: standalone 16:9 slide graphic (2560 x 1440, black background). Source: `index.html`, rendered by `render.mjs`.
- `slide3-matrix.png`: matrix for the black panel on slide 3 of `LunaWHW.pptx` (3200 x 1600, pure black background). Source: `slide3.html`, rendered by `render-slide3.mjs`.

Run `node luna/marketing/feature-matrix/render.mjs` or `node luna/marketing/feature-matrix/render-slide3.mjs` from the repo root.

## Slide 3 placement

The deck's slide 3 has a rounded black panel at:

- Shape origin: x 1,647,412, y 998,454 EMU
- Shape size: 11,869,615 x 5,597,769 EMU (its right edge runs past the slide edge; visible panel right edge is 12,192,000)
- Slide size: 12,192,000 x 6,858,000 EMU (16:9)

`slide3-matrix.png` is placed inside that panel at x 2,120,000, y 1,400,000 with size 9,520,000 x 4,760,000 EMU (2:1). Its background is pure black, so it blends with the panel while leaving clear margins on every side, including the rounded left corners.

The deck file edited in place is `luna/dev/mock-drives/deep/LunaWHW.pptx` (ignored dev data).

## Copy (plain-language points)

Advantages for Luna:

1. Buy once, no monthly plan. Luna: $49 once; no monthly fee. Google Drive: free 15 GB; paid plans from $1.99/mo. OneDrive: free 5 GB; paid plans from $1.99/mo.
2. Your files live on a drive you own. Luna: read on any computer; add drives. Google Drive / OneDrive: in Google's / Microsoft's cloud; buy more space.
3. No online account needed. Luna: just a local account; works at home. Google Drive / OneDrive: their account is required.
4. Cloud backup locked with your own recovery phrase. Luna: you hold the phrase. Google Drive / OneDrive: Google / Microsoft holds the keys (personal accounts).
5. Open source. Luna: anyone can inspect the code. Google Drive / OneDrive: closed source.

Disadvantages of the cloud services (not present on Luna):

6. Files can be deleted if you're idle or over limit. Google Drive: 2 years inactive, or 2 years over limit. OneDrive: 2 years inactive, or 6 months over limit. Luna: a disk in a drawer still works.
7. One space limit shared with email and photos. Google Drive: 15 GB for Drive, Gmail, and Photos. OneDrive: 5 GB with photos and mail attachments (Outlook.com attachments count toward cloud storage; the free 15 GB mailbox allowance is separate).
8. An AI assistant you never asked for. Google Drive: Gemini, on some Google paid plans. OneDrive: Copilot, on some Microsoft 365 plans.
9. Already installed on devices you own. Google Drive: many Android phones. OneDrive: Windows 10 and 11. Luna: only on a Luna you choose.

## Sources checked December 2026

Luna:

- `luna/README.md`: $49 file box, local-first, no subscription, drives served as-is.
- `luna/AGENTS.md`, `luna/connect/README.md`, and `luna/connect/internal/api/handlers/price_copy.go`: Luna Connect off by default; cloud backup costs $8/TB/month on monthly average storage, with a $3 monthly minimum once used and $0.01/GB egress after 3x stored amount.
- `luna/docs/drive-format/plan.md`: exFAT by default; LUKS2 + ext4 optional.
- `luna/docs/backups/SPEC.md` and `luna/docs/backups/ARCHIVE_MODEL.md`: cloud backups are sealed to users' recovery phrases; Connect cannot decrypt contents.
- `LICENSE`: AGPL-3.0; `luna/web/src/lib/openSourceLicenses.js` lists the third-party open-source components.

Google Drive:

- Plans and pricing: https://one.google.com/about/plans
- Storage quota, over-quota rules, and deletion after 2 years over quota: https://support.google.com/drive/answer/9312312
- Inactive account and product content deletion after 2 years: https://support.google.com/accounts/answer/12418290
- Client-side encryption is a Workspace enterprise feature, not a personal-account feature: https://knowledge.workspace.google.com/admin/security/protect-your-organizations-data-with-cse
- Gemini in Drive requires a qualifying Google AI or Workspace plan: https://support.google.com/drive/answer/13952129

Microsoft OneDrive:

- Plans and pricing: https://www.microsoft.com/en-us/microsoft-365/onedrive/onedrive-plans-and-pricing
- Storage quotas and over-quota deletion after 6 months: https://support.microsoft.com/en-us/onedrive/microsoft-storage-quotas
- Inactivity deletion after two years: https://support.microsoft.com/en-us/onedrive/why-did-i-get-a-message-saying-my-files-will-be-erased
- Free 5 GB cloud allowance includes Outlook.com attachments; free 15 GB mailbox allowance is separate: https://support.microsoft.com/en-us/onedrive/microsoft-storage-faqs
- Copilot in OneDrive requires Microsoft 365 Personal or Family (owner only on Family) or a work Copilot licence: https://support.microsoft.com/en-us/onedrive/frequently-asked-questions-about-copilot-in-onedrive
- Provider-managed encryption; Personal Vault is a second sign-in, not client-side encryption: https://support.microsoft.com/en-us/onedrive/protect-your-onedrive-files-in-personal-vault
- Preinstalled on Windows 10 and later: https://learn.microsoft.com/en-us/sharepoint/deploy-intune
