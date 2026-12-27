import { Download, KeyRound, Laptop, Smartphone } from "lucide-react";
import { Link } from "react-router-dom";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";

import { DESKTOP_APP_DOWNLOAD_URL, MOBILE_APP_DOWNLOAD_URL } from "../../../lib/appDownloads.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

export { DESKTOP_APP_DOWNLOAD_URL, MOBILE_APP_DOWNLOAD_URL };

export default function DevicesCategory() {
  return (
    <div className="space-y-4" data-slot="devices-category">
      <SettingsCard icon={Smartphone} title="Mobile app" index={0}>
        <p className="text-primary text-sm">
          Back up your photos from your phone onto your Luna.
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button asChild variant="primary">
            <a href={MOBILE_APP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
              <Download size={ICON_SIZE.sm} aria-hidden="true" />
              Download the Luna app for Android
            </a>
          </Button>
          <Button asChild variant="outline">
            <Link to="/settings#security" state={{ openCreateToken: true }}>
              <KeyRound size={ICON_SIZE.sm} aria-hidden="true" />
              Create an access token in Security
            </Link>
          </Button>
        </div>
      </SettingsCard>

      <SettingsCard icon={Laptop} title="Luna Desktop" index={1}>
        <p className="text-primary text-sm">
          Back up folders to your Luna, and keep a Luna folder in sync with
          your computer. The Linux download also works on Linux phones.
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button asChild variant="primary">
            <a href={DESKTOP_APP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
              <Download size={ICON_SIZE.sm} aria-hidden="true" />
              Download Luna Desktop
            </a>
          </Button>
          <Button asChild variant="outline">
            <Link to="/settings#security" state={{ openCreateToken: true }}>
              <KeyRound size={ICON_SIZE.sm} aria-hidden="true" />
              Create an access token in Security
            </Link>
          </Button>
        </div>
      </SettingsCard>
    </div>
  );
}
