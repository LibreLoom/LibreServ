# Luna comparison matrix

## Outputs

- `luna-feature-matrix.png`: standalone 16:9 slide graphic (2560 x 1440, pure black background). Source: `index.html`, rendered by `render.mjs`.
- Slide 3 of `LunaWHW.pptx`: built from native OOXML text boxes and thin rule shapes, with no embedded images. Generator: `build-slide3-ooxml.py`.

Run from the repo root:

```sh
node luna/marketing/feature-matrix/render.mjs
python3 luna/marketing/feature-matrix/build-slide3-ooxml.py IN.pptx OUT.pptx
```

The generated deck file edited in place for Luna is `luna/dev/mock-drives/deep/LunaWHW.pptx` (ignored dev data). The builder strips any prior matrix shapes or picture from slide 3 before adding the current 85 native shapes, so it can be rerun safely.

## Slide 3 geometry

The deck's slide 3 has a rounded black panel at:

- Shape origin: x 1,647,412, y 998,454 EMU
- Shape size: 11,869,615 x 5,597,769 EMU (its right edge runs past the 12,192,000-wide slide; the visible panel is clipped at the slide edge)
- Slide size: 12,192,000 x 6,858,000 EMU (16:9)

The native matrix content occupies x 2,120,000..11,840,000 and y 1,300,000..6,300,000 EMU (9,720,000 x 5,000,000 EMU). That leaves clear margins inside the visible black panel on all four sides, including the rounded left corners. Everything is built from native text boxes (`p:sp` with `p:txBody`) and thin filled rectangles used as hairline rules.

## Copy (plain-language points)

Advantages for Luna:

1. Buy once, no monthly plan. Luna: $49 once; no monthly fee. Google Drive: free 15 GB; paid from $1.99/mo. OneDrive: free 5 GB; paid from $1.99/mo.
2. Your files live on a drive you own. Luna: read on any PC; add drives. Google Drive / OneDrive: in Google's / Microsoft's cloud; buy space.
3. No online account needed. Luna: local login; works at home. Google Drive / OneDrive: their account is required.
4. Offsite backup locked with your recovery phrase. Luna: you hold the phrase. Google Drive / OneDrive: Google / Microsoft holds the keys (personal accounts).
5. Open source. Luna: anyone can inspect it. Google Drive / OneDrive: closed source.

Disadvantages of the cloud services (not present on Luna):

6. Files can be deleted if you're idle or over limit. Google Drive: 2 years idle, 2 years over limit. OneDrive: 2 years idle, 6 months over limit. Luna: a disk in a drawer works.
7. One space limit shared with email and photos. Google Drive: 15 GB with Gmail and Photos. OneDrive: 5 GB with photos and email (Outlook.com attachments count toward cloud storage; the free 15 GB mailbox allowance is separate).
8. An AI assistant you never asked for. Google Drive: Gemini, on some paid plans. OneDrive: Copilot, on some Microsoft plans.
9. Already installed on devices you own. Google Drive: many Android phones. OneDrive: Windows 10 and 11. Luna: only on a Luna you choose.

## Sources checked December 2026

Luna:

- `luna/README.md`: $49 file box, local-first, no subscription, drives served as-is.
- `luna/AGENTS.md`, `luna/connect/README.md`, and `luna/connect/internal/api/handlers/price_copy.go`: Luna Connect off by default; offsite backup costs $8/TB/month on monthly average storage, with a $3 monthly minimum once used and $0.01/GB egress after 3x stored amount.
- `luna/docs/drive-format/plan.md`: exFAT by default; LUKS2 + ext4 optional.
- `luna/docs/backups/SPEC.md` and `luna/docs/backups/ARCHIVE_MODEL.md`: offsite backups are sealed to users' recovery phrases; Connect cannot decrypt contents.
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
