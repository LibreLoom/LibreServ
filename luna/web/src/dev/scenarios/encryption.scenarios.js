// Password-protected drives: the physical locked sticks on Files, the unlock
// prompt, the Encryption sheet, Protect and Remove protection (both hand off to
// the one erase window), and backups paired with encrypted or disconnected drives.
// Handlers live in ../fake/handlers/crypt.js (and format.js for the erase).
//
// A closed container is a physical fact about a stick: registered rows have no
// `locked` field, and a closed encrypted row is simply disconnected (state
// "missing"). The password that opens a drive in these scenarios is
// correct-horse-1 unless a scenario says otherwise. Five wrong tries lock a
// person out of one physical stick.
import { backup, drive, summary, user, DEFAULT_NOW } from "../fake/world.js";
import { encryptDrive } from "../fake/handlers/crypt.js";

const A = "Encryption";
const GB = 1_000_000_000;
const SHEET = "Open Encryption from the card's three-dot button";
const STICK = "Samsung portable SSD";

const second = (w) => {
  w.drives.push(drive({ id: "d2", label: "Backup drive" }));
  w.summaries.d2 = summary("d2", { total_bytes: 128 * GB, free_bytes: 100 * GB, used_bytes: 28 * GB, shortcuts: [] });
  w.fs = { ...(w.fs || {}), d2: { nodes: {}, trash: [] } };
};
const asMember = (w) => {
  w.users.push(user({ id: "u2", username: "sam", display_name: "Sam", role: "user" }));
  w.sessionUserId = "u2";
  w.access = [{ id: "g1", user_id: "u2", kind: "path", drive_id: "d1", drive_label: "Family photos", path: "Photos", caps: "view" }];
};
/** A closed physical stick with no Luna drive row behind it. */
const vault = (extra = {}) => ({
  name: "sdq", model: "WD Elements drive", size_bytes: 500 * GB, fs_type: "crypto_LUKS", readable: false, encrypted: true, locked: true,
  volume_label: "Family vault", entries: [], ...extra,
});
const at = (s) => Math.floor(DEFAULT_NOW / 1000) - s;

/** @type {import("./registry.js").Scenario[]} */
export default [
  // ── Locked drives on Files ────────────────────────────────────────────────
  {
    id: "encryption/locked-card", area: A, title: "A locked stick on the Files page (Admin)", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); },
    check: [
      "The Locked drives section shows the physical stick by model (Samsung portable SSD) and size, never by a drive label",
      "Its card says Locked and has a password field and an Unlock button: no storage bar, no Open",
      "The right password (correct-horse-1) opens it: one toast says Drive unlocked",
      "The stick leaves Locked drives, and Family photos is Ready under the main drives with Open",
    ],
  },
  {
    id: "encryption/locked-section", area: A, title: "An added locked stick and one Luna hasn't added", url: "/files",
    seed: (w) => {
      encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB });
      w.detected.push(vault());
    },
    check: [
      "Both locked sticks sit under Locked drives, shown by model (Samsung portable SSD and WD Elements drive) and size",
      "Neither is under Unrecognized drives",
      "Unlocking Samsung portable SSD with correct-horse-1 opens Family photos under the main drives",
      "Unlocking WD Elements drive with correct-horse-1 adds Family vault with the toast Drive unlocked and added.",
    ],
  },
  {
    id: "encryption/locked-card-dark", area: A, title: "A locked stick's card, dark", url: "/files", theme: "dark",
    seed: (w) => { encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); },
    check: ["Every word on the Locked drives card reads clearly", "The password field and Unlock button are visible against the card"],
  },
  {
    id: "encryption/locked-file-page", area: A, title: "Open a disconnected protected drive straight from a link", url: "/files/d1",
    seed: (w) => { encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); },
    check: [
      "The page says Drive unplugged and that the drive isn't connected, and points to Locked drives on the Files page",
      "It does not offer a password field: only an Admin can unlock the stick",
      "Go to Files goes to Files, where the stick sits under Locked drives",
    ],
  },
  {
    id: "encryption/locked-member", area: A, title: "A Member whose shared drive is disconnected", url: "/files",
    seed: (w) => { asMember(w); encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); },
    check: [
      "The shared folder's card says the drive is not connected and to ask an Admin to plug it in or unlock it",
      "No Locked drives section and no password prompt",
      "No Encryption, Lock, Eject or Remove anywhere",
      "No Open or Share button while the drive is disconnected",
    ],
  },
  {
    id: "encryption/locked-member-dashboard", area: A, title: "Dashboard for a Member: protected drive not connected", url: "/",
    seed: (w) => { asMember(w); encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); },
    check: [
      "The drive card says Unplugged and that an Admin plugs it back in and unlocks it with its password",
      "No password prompt on the dashboard",
      "No Needs you row about the drive",
    ],
  },
  {
    id: "encryption/locked-unplugged", area: A, title: "The stick is unplugged: a remembered drive, no password prompt", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); w.detected = []; },
    check: [
      "Family photos sits under the main drives, shown as Unplugged with no password prompt",
      "Its note says it is not connected and to unlock it from Locked drives on the Files page",
      "No Locked drives section appears",
    ],
  },
  // ── Wrong passwords ───────────────────────────────────────────────────────
  {
    id: "encryption/wrong-password", area: A, title: "Wrong password", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); },
    check: [
      "A wrong password shakes the field and says That password didn't work., under the field",
      "No toast",
      "Typing again clears the message",
      "The fifth wrong try says to wait a few minutes",
      "After that the prompt stays disabled and refuses more tries",
    ],
  },
  {
    id: "encryption/too-many-tries", area: A, title: "Already locked out after wrong tries", url: "/files",
    seed: (w) => {
      encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB });
      const device = w.drives.find((d) => d.id === "d1").device;
      w.unlockTries = { [`u1:${device}`]: { count: 5, until: Math.floor(DEFAULT_NOW / 1000) + 300 } };
    },
    check: [
      "The first password, even the right one, says Too many wrong tries. Wait a few minutes and disables the prompt",
      "The message gives no clock, because Luna doesn't send one",
    ],
  },
  {
    id: "encryption/unlock-busy", area: A, title: "Unlock refused: Luna is working on the stick", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); },
    faults: [{ match: "POST /api/v1/drives/sdd1/unlock", mode: "409", code: "drive_busy", message: "Luna is already working on this drive. Wait until it finishes." }],
    check: ["The message shows under the field with no toast", "The password stays typed so they can try again"],
  },
  // ── The Encryption sheet ─────────────────────────────────────────
  {
    id: "encryption/sheet-plain", area: A, title: "Sheet on a drive with no password", url: "/files",
    check: [SHEET, "It says Not protected and that anyone who plugs the drive into a computer can read it", "Protect with a password is the one button; the line under it says it erases the drive first", "No Lock, Change password or Remove protection"],
  },
  {
    id: "encryption/protect-plain-drive", area: A, title: "Protect a plain drive with a password", url: "/files",
    check: [
      SHEET,
      "Protect with a password asks for a password twice, with one plain warning that there is no way to get it back",
      "An empty password or two different entries: an inline message and a shake, nothing sent",
      "Continue opens the erase window with the drive's real contents, a 30 second countdown, and the line about the password",
      "Erase drive -> steps (including setting up the password) -> Drive is ready -> Open drive",
      "The card turns to Ready, and the sheet now says Protected · Unlocked",
      "Lock it: one toast says Drive locked., the card shows Unplugged, and the stick appears under Locked drives",
      "Unlock the stick with the new password (not correct-horse-1): Family photos is Ready again",
    ],
  },
  {
    id: "encryption/sheet-unlocked", area: A, title: "Sheet on a protected, unlocked drive", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { open: true, model: STICK, size_bytes: 500 * GB }); },
    check: [
      SHEET,
      "Pill says Protected · Unlocked",
      "Lock, Change password and Remove protection (the caution button) are offered",
      "Lock closes the drive: one toast says Drive locked., the card shows Unplugged, and the sheet says Protected · Not connected with every button disabled",
      "On Files the stick appears under Locked drives",
    ],
  },
  {
    id: "encryption/sheet-disconnected", area: A, title: "Sheet on a disconnected protected drive", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); },
    check: [
      SHEET,
      "Pill says Protected · Not connected",
      "It says the drive isn't connected and to unlock it from Locked drives on the Files page",
      "No password prompt; Lock, Change password and Remove protection are disabled",
    ],
  },
  {
    id: "encryption/lock-busy", area: A, title: "Lock refused: files are open", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { open: true }); w.drives[0].lockBusy = true; },
    check: [SHEET, "Lock shows Something is still using this drive, inline in the sheet, and no toast", "The drive stays unlocked"],
  },
  {
    id: "encryption/change-password", area: A, title: "Change the password", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { open: true }); },
    check: [
      SHEET,
      "Change password asks for the current one, then the new one twice",
      "A wrong current password (not correct-horse-1) shakes under its field",
      "An empty or mismatched new password is refused in the sheet before anything is sent",
      "A good change (brand-new-pass-2) gives one toast and returns to the sheet",
      "Lock, then unlock the stick from Locked drives: the new password works and correct-horse-1 doesn't",
    ],
  },
  {
    id: "encryption/remove-protection", area: A, title: "Remove protection (erases the drive)", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { open: true }); },
    check: [
      SHEET,
      "Remove protection says plainly that it erases everything on the drive and can't be undone",
      "The caution button is Remove protection and erase; Back returns to the sheet",
      "The erase window lists the drive's own folders and files (it is unlocked) and waits 30 seconds",
      "After it finishes the card is Ready, the sheet says Not protected, and no Locked drives card appears",
    ],
  },
  {
    id: "encryption/sheet-unplugged", area: A, title: "Sheet on an unplugged protected drive", url: "/files",
    seed: (w) => { encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); w.detected = []; },
    check: [SHEET, "Pill says Protected · Not connected; it says the drive isn't connected", "Every button is disabled", "No password prompt"],
  },
  // ── Locked sticks Luna hasn't added before ────────────────────────────────
  {
    id: "encryption/add-encrypted", area: A, title: "Unlock and add a protected stick Luna hasn't added", url: "/files",
    seed: (w) => { w.detected = [vault()]; },
    check: [
      "The stick sits under Locked drives by model and size, not under Unrecognized drives",
      "Nothing says the drive was already added or not added",
      "A wrong password shakes inline and says That password didn't work.",
      "The right password (correct-horse-1) unlocks and adds it as Family vault: one toast says Drive unlocked and added.",
      "The stick leaves Locked drives and Family vault is Ready under the main drives",
    ],
  },
  {
    id: "encryption/add-encrypted-forgotten", area: A, title: "Forgot the password: erase and start over", url: "/files",
    seed: (w) => { w.detected = [vault({ password: "something-else-9" })]; },
    check: [
      "The stick sits under Locked drives",
      "Add drive opens the Add-drive window with the password prompt and, under it, Don't know the password? There is no way to get it back",
      "Erase and start over opens the erase window (inside this task), with the part shown as locked and a 30 second wait",
      "After it finishes the drive is Ready and plain",
    ],
  },
  {
    id: "encryption/add-blank-protect", area: A, title: "Blank drive: protect it while adding", url: "/files",
    seed: (w) => { w.detected = [{ name: "sdb", model: "Blank USB stick", size_bytes: 32 * GB, fs_type: null, readable: false, needs_setup: true, entries: [] }]; },
    check: [
      "Add drive offers Erase and Erase & Encrypt, each with an info hint",
      "Erase & Encrypt asks for the password twice, with the no-recovery warning, inside the window",
      "Continue closes it and opens the one erase window with the password (no wait: the drive is blank)",
      "Done: the drive is Ready and Encryption says Protected · Unlocked. Nothing was erased twice",
    ],
  },
  {
    id: "encryption/add-readable-no-protect", area: A, title: "A readable drive is added as it is", url: "/files",
    seed: (w) => { w.detected = [{ name: "sdb", model: "SanDisk USB stick", size_bytes: 32 * GB, fs_type: "exfat", readable: true, entries: [{ kind: "folder", name: "Photos" }] }]; },
    check: [
      "Add drive offers Add this drive only: no Erase or Erase & Encrypt, because adding changes nothing on it",
      "Afterwards the card's Encryption offers Protect with a password",
    ],
  },
  // ── Dashboard and backups ─────────────────────────────────────────────────
  {
    id: "encryption/dashboard-disconnected", area: A, title: "Dashboard: a protected drive is not connected", url: "/",
    seed: (w) => { encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB }); },
    check: [
      "The drive card says Unplugged and that it plugs back in and unlocks with its password",
      "No password prompt and no Needs you row about a locked drive",
    ],
  },
  {
    id: "encryption/dashboard-two-disconnected", area: A, title: "Dashboard: two protected drives disconnected, backup untouched", url: "/",
    seed: (w) => {
      second(w);
      encryptDrive(w, "d1", { model: STICK, size_bytes: 500 * GB });
      encryptDrive(w, "d2", { model: "Backup drive", size_bytes: 128 * GB });
      w.backups = [backup({ source_drive: "d1", source_drive_name: "Family photos", target_drive: "d2", target_drive_name: "Backup drive", last_ok_at: at(3600) })];
    },
    check: [
      "Both drive cards say Unplugged with no password prompt",
      "No Needs you row says a drive is locked or backups are paused",
      "The backups line does not say a backup is paused",
    ],
  },
  {
    id: "encryption/backup-to-disconnected-refused", area: A, title: "Back up to a disconnected drive", url: "/files",
    seed: (w) => { second(w); encryptDrive(w, "d2", { model: "Backup drive", size_bytes: 128 * GB }); },
    check: [
      "Open Back up on Family photos and choose the disconnected Backup drive",
      "The message says Connect Backup drive first, then try again.",
      "No backup was created",
      "Unlock the Backup drive stick from Locked drives, then Back up again: the backup is accepted",
    ],
  },
  {
    id: "encryption/backup-waiting-disconnected", area: A, title: "Backup list while its drive is disconnected", url: "/files",
    seed: (w) => {
      second(w);
      encryptDrive(w, "d2", { model: "Backup drive", size_bytes: 128 * GB });
      w.backups = [backup({ source_drive: "d1", source_drive_name: "Family photos", target_drive: "d2", target_drive_name: "Backup drive", last_ok_at: at(3600), last_error: "Waiting: Backup drive isn't connected." })];
    },
    check: [
      "Open Back up on Family photos: the backup says Waiting, with Backup drive isn't connected.",
      "Back up now says Waiting: Backup drive isn't connected.",
      "Unlock the Backup drive stick from Locked drives, then Back up now: the backup is back to normal",
    ],
  },
  {
    id: "encryption/backup-to-plain-refused", area: A, title: "Back up a protected drive to a plain one", url: "/files",
    seed: (w) => { second(w); encryptDrive(w, "d1", { open: true }); },
    check: [
      "Open Back up on the protected drive and choose the plain Backup drive",
      "The sheet shows Luna's own message: back up an encrypted drive only to an encrypted drive",
      "No backup was created",
      "Protect the Backup drive first (Encryption -> Protect), then the backup is accepted",
    ],
  },
  // ── Who may do what ───────────────────────────────────────────────────────
  {
    id: "encryption/member-cannot-manage", area: A, title: "A Member can't lock or change protection", url: "/files",
    seed: (w) => { asMember(w); encryptDrive(w, "d1", { open: true }); },
    check: [
      "The Member's Files page has no Encryption, Lock or Remove",
      "Sign in as Admin: the card has Encryption",
      "In the Break things panel, send POST /api/v1/drives/d1/lock as the Member: the fake answers 403 Only an Admin can lock this drive.",
    ],
  },
];
