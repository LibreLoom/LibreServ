import { Info, Laptop, Palette, Plug, Shield, Users } from "lucide-react";

// adminOnly categories change this Luna itself (updates), so they stay hidden
// from members who cannot change them.
// Luna Connect and offsite backup share one entry: pairing, the address and
// what is stored offsite are one thing to the person using them, and the
// recovery phrase card lives there too.
// Labels match Sol's clean category style (Appearance, Security, About)
// rather than euphemistic phrasing.
const CATEGORIES = [
  {
    id: "luna_connect",
    label: "Luna Connect",
    icon: Plug,
    keywords: [
      "offsite", "offsite backup", "backup", "offsite storage", "remote access",
      "pair", "pairing", "link", "address", "public address", "url", "domain",
      "network", "outside home", "recovery phrase", "recovery words", "phrase",
      "private backup", "storage", "website",
    ],
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: Palette,
    keywords: [
      "look", "look and feel", "display", "theme", "dark", "dark mode", "night",
      "light", "color", "colour", "palette", "time", "clock", "12-hour",
      "24-hour", "animation", "animations", "motion", "vibration", "haptics",
      "buzz", "tips", "hints",
    ],
  },
  {
    id: "security",
    label: "Security",
    icon: Shield,
    keywords: [
      "password", "passcode", "sign in", "login", "log in", "sign out", "logout",
      "profile", "account", "name", "browser", "browsers", "session", "sessions",
      "credentials",
    ],
  },
  {
    id: "users",
    label: "Users",
    icon: Users,
    adminOnly: true,
    keywords: [
      "user", "member", "people", "account", "accounts", "invite", "invitation",
      "invitations", "permission", "permissions", "admin", "role", "roles",
      "share", "sharing", "add user",
    ],
  },
  {
    id: "devices",
    label: "Devices",
    icon: Laptop,
    keywords: [
      "device", "phone", "mobile", "tablet", "computer", "desktop", "app", "apps",
      "android", "sync", "backup", "connect", "disconnect", "reconnect", "sign out",
      "session", "sessions", "codes",
    ],
  },
  {
    id: "about",
    label: "About",
    icon: Info,
    adminOnly: true,
    keywords: [
      "version", "update", "updates", "upgrade", "software", "reset",
      "factory reset", "erase", "wipe", "device token", "token", "licence",
      "license", "licenses", "open source", "support", "donate", "ko-fi",
      "system check", "system checks", "health", "diagnostics", "address",
      "network", "channel", "beta", "stable", "feed", "source", "signing key",
      "signing keys",
    ],
  },
];

/**
 * Categories visible to a user with the given admin status. Luna Connect only
 * shows once a device token is saved (it is entered in About -> Advanced).
 */
export function visibleCategories(isAdmin, deviceTokenSet = false) {
  return CATEGORIES.filter(
    (c) => (isAdmin || !c.adminOnly) && (c.id !== "luna_connect" || deviceTokenSet),
  );
}
