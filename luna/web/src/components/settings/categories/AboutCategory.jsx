import { Heart, Coffee } from "lucide-react";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ValueDisplay from "@libreloom/ui/components/common/ValueDisplay.jsx";
import SystemUpdatesCard from "./SystemUpdatesCard.jsx";
import SystemChecksCard from "./SystemChecksCard.jsx";
import UpdateSourceCard from "./UpdateSourceCard.jsx";
import AccessAddressesCard from "./AccessAddressesCard.jsx";
import OpenSourceLicenses from "./OpenSourceLicenses.jsx";
import ResetLunaCard from "./ResetLunaCard.jsx";
import { useAuth } from "../../../context/AuthContext";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

export default function AboutCategory() {
  // AuthContext already fetched /api/v1/setup at boot; reuse its answer.
  const { setup } = useAuth();
  const deviceName = setup?.name || "Luna";

  return (
    <div className="space-y-4" data-slot="about-category">
      <SystemUpdatesCard index={0} />

      <SettingsCard icon={Coffee} title="Support Luna" padding={false} index={1} keywords={["support", "donate", "donation", "ko-fi", "coffee", "contribution", "open source"]}>
        <div className="px-5 py-4">
          <p className="text-sm leading-relaxed">
            Luna is free and open source. If it helps you, a small, optional contribution keeps it
            going.
          </p>
          <div className="mt-4">
            <Button asChild variant="primary">
              <a href="https://ko-fi.com/libreloom" target="_blank" rel="noopener noreferrer">
                <Coffee size={ICON_SIZE.md} aria-hidden="true" />
                Support us on Ko-fi
              </a>
            </Button>
          </div>
        </div>
      </SettingsCard>

      <AccessAddressesCard index={2} />

      <UpdateSourceCard index={3} />

      <SystemChecksCard index={4} />

      <SettingsCard icon={Heart} title="Luna" padding={false} index={5} keywords={["about", "version", "device name", "licence", "license", "open source licenses", "credits", "made with love"]}>
        <div className="px-5 py-4">
          <p className="text-sm leading-relaxed">
            Luna is your home file box. It keeps your photos, documents, and backups on your own
            hardware.
          </p>
          <div className="mt-4">
            <ValueDisplay label="This Luna" value={deviceName} />
          </div>
          <div className="mt-4">
            <OpenSourceLicenses />
          </div>
          <div className="mt-4 pt-4 border-t border-primary/10">
            <div className="flex items-center gap-2 text-sm">
              <Heart size={ICON_SIZE.sm} className="text-primary" aria-hidden="true" />
              <span>Made with love: for everyone, by everyone.</span>
            </div>
          </div>
        </div>
      </SettingsCard>

      <ResetLunaCard index={6} />
    </div>
  );
}
