// The email backup file's world: one account, 60 conversations (32 Inbox, 12 Sent,
// 10 Projects, 6 Receipts), the six people, eight attachments, five subscriptions,
// seven November 2026 events, 214 messages that left their folders, and the storage
// rows. dev/fake/handlers/mailbak.js answers the routes from this.
//
// A scenario turns a knob on world.mailbak (a partial object is filled in from here):
//   state        "ready" (default), "setup", "reconnect" or "paused"
//   problem      null, or { code, message } for the status pill's tooltip
//   address, provider, provider_name, signin, host, port, security
//   schedule, paused, index_search, index_ocr, index_photos
//   staged, staged_senders, staged_left   what Save will delete
//   sync_until   ms timestamp while a sync is running
//
// The provider comes from the address, as the wizard finds it: @gmail.com gives
// Gmail with its warning, @outlook.com (and hotmail.com, live.com, msn.com) gives
// Outlook, @proton.me is refused, and @notarealdomain.invalid has no mail servers.
// Anything else is Fastmail. iCloud and Yahoo addresses are recognised too, so the
// provider sketches work. A password of "wrong" fails sign-in, a host of
// "bad.example" cannot be reached, and a host of "badcert.example" has a
// certificate this Luna does not trust.

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A unix second in November 2026 (the month the sketches show). */
const at = (month, day, hour = 9, minute = 0) => Math.floor(Date.UTC(2026, month - 1, day, hour, minute) / 1000);

export const OWNER_ADDR = "maria@chenfamily.example";
const OWNER_NAME = "Maria";
export const GMAIL_WARNING = "App passwords need 2-step verification, and Google can stop allowing them. New mail then stops syncing, but everything already backed up stays.";
export const FASTMAIL_HELP = "https://www.fastmail.help/hc/articles/360058752854";
export const FINGERPRINT = "4F:A1:9C:E2:7D:31:88:0B:5C:2E:9A:44:61:F0:12:8C:73";

const PROVIDER_NAMES = {
  fastmail: "Fastmail",
  gmail: "Gmail",
  icloud: "iCloud Mail",
  yahoo: "Yahoo Mail",
  outlook: "Outlook",
  generic: "Other provider",
  proton: "Proton Mail",
};

/** The display name for a provider id (generic is the address's domain). */
export function providerName(provider, domain = "") {
  if (provider === "generic") return domain || "Other provider";
  return PROVIDER_NAMES[provider] || domain || "Other provider";
}

const VENDORS = {
  fastmail: {
    name: "Fastmail", host: "imap.fastmail.com", port: 993, mx: "in1-smtp.messagingengine.com",
    signin: "app_password", help: { kind: "vendor", url: FASTMAIL_HELP }, warning: null,
  },
  gmail: {
    name: "Gmail", host: "imap.gmail.com", port: 993, mx: "aspmx.l.google.com",
    signin: "app_password", help: { kind: "vendor", url: "https://support.google.com/accounts/answer/185833" },
    warning: GMAIL_WARNING,
  },
  icloud: {
    name: "iCloud Mail", host: "imap.mail.me.com", port: 993, mx: "mx01.mail.icloud.com",
    signin: "app_password", help: { kind: "vendor", url: "https://support.apple.com/102654" }, warning: null,
  },
  yahoo: {
    name: "Yahoo Mail", host: "imap.mail.yahoo.com", port: 993, mx: "mx1.mail.yahoo.com",
    signin: "app_password", help: { kind: "vendor", url: "https://help.yahoo.com/kb/sln15241.html" }, warning: null,
  },
  outlook: {
    name: "Outlook", host: "outlook.office365.com", port: 993, mx: "example-com.mail.protection.outlook.com",
    signin: "microsoft", help: { kind: null, url: null }, warning: null,
  },
};

function providerForDomain(domain) {
  if (domain === "gmail.com" || domain === "googlemail.com" || domain.endsWith(".gmail.com")) return "gmail";
  if (["outlook.com", "hotmail.com", "live.com", "msn.com"].some((d) => domain === d || domain.endsWith(`.${d}`))) return "outlook";
  if (domain === "proton.me" || domain === "protonmail.com" || domain.endsWith(".protonmail.ch")) return "proton";
  if (["icloud.com", "me.com", "mac.com"].some((d) => domain === d || domain.endsWith(`.${d}`))) return "icloud";
  if (domain === "yahoo.com" || domain.endsWith(".yahoo.com")) return "yahoo";
  return "fastmail";
}

/**
 * What /setup/check-address answers for an address. On success: the domain,
 * provider, server and help rows. On failure: the status, code and plain text.
 */
export function addressInfo(address) {
  const text = String(address || "").trim();
  const domain = (text.split("@")[1] || "").toLowerCase();
  if (!domain || domain === "notarealdomain.invalid") {
    const shown = domain || text;
    return {
      ok: false, status: 422, code: "no_mail_servers", domain: shown,
      message: `No mail servers found for ${shown}. Check the address for typos.`,
    };
  }
  const provider = providerForDomain(domain);
  if (provider === "proton") {
    return {
      ok: false, status: 422, code: "provider_unsupported",
      message: "Proton Mail can't be backed up here. Proton only lets email apps in through its own Bridge app.",
    };
  }
  const vendor = VENDORS[provider];
  return {
    ok: true, domain, provider, provider_name: vendor.name, mx_host: vendor.mx,
    signin: vendor.signin,
    server: { host: vendor.host, port: vendor.port, security: "tls" },
    help: { ...vendor.help }, warning: vendor.warning,
  };
}

// ── People ─────────────────────────────────────────────────────────────────
const PEOPLE = [
  {
    key: "maria@chenbuilds.example", name: "Maria Chen",
    addrs: ["maria@chenbuilds.example", "maria.chen@example.com"],
    count: 412, attachments: 38, first: at(3, 14, 10, 0) - 7 * 365 * DAY, last: at(11, 27, 9, 14),
    per_year: [14, 22, 38, 60, 85, 100, 70, 23],
    often_with: ["dev@patelbuilds.example", "sam@okafor.example"],
  },
  {
    key: "dev@patelbuilds.example", name: "Dev Patel",
    addrs: ["dev@patelbuilds.example"],
    count: 287, attachments: 12, first: at(5, 2, 9, 0) - 7 * 365 * DAY, last: at(11, 24, 9, 34),
    per_year: [8, 15, 27, 40, 58, 70, 45, 24],
    often_with: ["maria@chenbuilds.example", "anna@lindqvist.example"],
  },
  {
    key: "anna@lindqvist.example", name: "Anna Lindqvist",
    addrs: ["anna@lindqvist.example"],
    count: 241, attachments: 22, first: at(1, 18, 12, 0) - 6 * 365 * DAY, last: at(11, 19, 9, 34),
    per_year: [0, 12, 24, 35, 48, 60, 40, 22],
    often_with: ["dev@patelbuilds.example", "maria@chenbuilds.example"],
  },
  {
    key: "billing@fastmail.example", name: "Fastmail",
    addrs: ["billing@fastmail.example"],
    count: 190, attachments: 8, first: at(1, 2, 9, 0) - 7 * 365 * DAY, last: at(11, 26, 9, 17),
    per_year: [20, 22, 24, 25, 26, 28, 24, 21],
    often_with: [],
  },
  {
    key: "hello@library.example", name: "City Library",
    addrs: ["hello@library.example"],
    count: 133, attachments: 0, first: at(3, 9, 9, 0) - 5 * 365 * DAY, last: at(11, 22, 10, 8),
    per_year: [0, 0, 15, 20, 24, 28, 25, 21],
    often_with: [],
  },
  {
    key: "sam@okafor.example", name: "Sam Okafor",
    addrs: ["sam@okafor.example"],
    count: 96, attachments: 3, first: at(2, 11, 9, 0) - 4 * 365 * DAY, last: at(10, 30, 16, 0),
    per_year: [0, 0, 0, 12, 18, 24, 22, 20],
    often_with: ["maria@chenbuilds.example", "anna@lindqvist.example"],
  },
];

const SENDERS = {
  maria: ["Maria Chen", "maria@chenbuilds.example"],
  dev: ["Dev Patel", "dev@patelbuilds.example"],
  anna: ["Anna Lindqvist", "anna@lindqvist.example"],
  fastmail: ["Fastmail", "billing@fastmail.example"],
  library: ["City Library", "hello@library.example"],
  sam: ["Sam Okafor", "sam@okafor.example"],
  dental: ["Bright Smile Dental", "reception@brightsmile.example"],
  airnord: ["Air Nord", "bookings@airnord.example"],
  railco: ["Rail Co", "tickets@railco.example"],
  bank: ["Northway Bank", "statements@northway.example"],
  shopright: ["ShopRight", "orders@shopright.example"],
  climbgym: ["Climbing Gym", "hello@climbgym.example"],
};

// ── Folders ────────────────────────────────────────────────────────────────
const FOLDERS = [
  { name: "Inbox", role: "inbox", count: 12408, unread: 12, selected: true },
  { name: "Sent", role: "sent", count: 5120, unread: 0, selected: true },
  { name: "Projects", role: "other", count: 1330, unread: 4, selected: true },
  { name: "Receipts", role: "other", count: 861, unread: 0, selected: true },
  { name: "Archive", role: "archive", count: 24011, unread: 0, selected: false },
  { name: "Drafts", role: "drafts", count: 38, unread: 0, selected: false },
  { name: "Junk", role: "junk", count: 3911, unread: 0, selected: false },
  { name: "Trash", role: "trash", count: 1204, unread: 0, selected: false },
  { name: "Travel", role: "other", count: 217, unread: 0, selected: false },
];

// ── The eight attachments from the sketches ────────────────────────────────
const ATTACHMENTS = {
  "quote-v2.pdf": { mime: "application/pdf", size: 217088, hash: "9f1c83d2a6e47b51c0d9f3a2b8e61477c5d0a9f2e7b8c3d4a5e6f70819a2b3c4" },
  "layout.png": { mime: "image/png", size: 1258291, hash: "3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f708192a3", thumb: true },
  "receipt-2026-11.pdf": { mime: "application/pdf", size: 38912, hash: "7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f70819a2b3c4d5e6f708192a3b4" },
  "hike-route.gpx": { mime: "application/gpx+xml", size: 98304, hash: "1a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f7081" },
  "IMG_4821.jpg": { mime: "image/jpeg", size: 3565158, hash: "5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d", thumb: true },
  "lease-signed.pdf": { mime: "application/pdf", size: 1887437, hash: "2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f70819a" },
  "budget.xlsx": { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 65536, hash: "6f70819a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e" },
  "tickets.pdf": { mime: "application/pdf", size: 419840, hash: "819a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f70819a2b3c4d5e6f708" },
};

// ── 60 conversations ───────────────────────────────────────────────────────
// [subject, sender key, text, options]. For Sent the key is the recipient.
// Options: n (messages in the thread), unread, attachments, html, event, when.
/** @type {[string, string, string, any?][]} */
const INBOX = [
  ["Kitchen quote and timeline", "maria", "Thanks for the call. I attached the revised quote and the timeline for the week of the 7th. Let me know if the start date still works.", { n: 3, unread: true, attachments: ["quote-v2.pdf", "layout.png"], html: true, event: "kitchen", when: at(11, 27, 9, 14) }],
  ["Your invoice for November", "fastmail", "Your payment of $5.00 was received. The receipt is attached for your records.", { unread: true, attachments: ["receipt-2026-11.pdf"] }],
  ["Saturday hike", "dev", "Works for me. I can drive, leaving at 7 from the usual spot. The forecast looks dry until lunch.", { n: 5, unread: true, attachments: ["hike-route.gpx"], event: "hike" }],
  ["Hold ready: The Overstory", "library", "Your hold is ready for pickup until Dec 3 at the front desk.", { event: "hold" }],
  ["Deposit and start date", "maria", "Sounds good, I will confirm the start date by Friday. The deposit invoice is ready when you are."],
  ["Photos from the lake", "anna", "Here are the ones from Sunday. The sunset ones came out well.", { unread: true, attachments: ["IMG_4821.jpg"] }],
  ["Appointment reminder", "dental", "This is a reminder of your appointment on Tuesday at 9:30. Reply if you need to move it.", { when: at(11, 1, 8, 0), event: "dentist" }],
  ["Your flight to Oslo", "airnord", "Your flight is confirmed. The booking reference is QK7P2M. Bag drop opens two hours before.", { n: 2, unread: true, when: at(11, 2, 18, 0), event: "flight" }],
  ["Library card renewal", "library", "Your card is due for renewal. Bring proof of address to any branch."],
  ["Re: Garden fence quote", "dev", "The fence panels are in stock again. I can start on the 14th if the weather holds."],
  ["Winter boiler service", "sam", "The boiler service is booked for the 26th between 8 and 12. I will leave the key with the neighbour."],
  ["Kitchen appliances", "maria", "The oven and hob are both included in the quote. Delivery is two weeks after the work finishes."],
  ["Neighbourhood meeting notes", "anna", "Notes from Thursday are on the noticeboard. The next meeting is in January."],
  ["Re: Holiday let deposit", "sam", "The deposit cleared this morning. I will send the signed agreement once it is scanned."],
  ["Tax papers for 2025", "fastmail", "Your annual statement is ready. Keep it with your other tax papers."],
  ["Your receipt from ShopRight", "shopright", "Thanks for your order. Your receipt is ready in your account."],
  ["Climbing gym schedule", "climbgym", "The winter timetable starts on the 3rd. Wednesday evenings are now beginners only."],
  ["Kitchen quote, follow-up", "maria", "One more thing: the quote includes the tiling, but not the underfloor heating. Do you want that added?"],
  ["Water bill", "bank", "Your water bill for October is ready. The amount will be taken on the 12th."],
  ["Sunday lunch?", "anna", "Are you free on Sunday? I can make the soup if you bring the bread."],
  ["Hike photos", "dev", "I put the photos in the shared folder. The one at the ridge is my favourite."],
  ["New library hours", "library", "From November the library opens at 9 on weekdays and closes at 6 on Saturdays."],
  ["Invoice paid", "fastmail", "This is a receipt for your November payment. Nothing else is needed."],
  ["Re: Deposit and start date", "maria", "Friday works for me. I will bring the updated schedule."],
  ["Fence paint colour", "dev", "The colour you picked is back in stock. I can pick up two tins on Saturday."],
  ["Insurance renewal", "bank", "Your home insurance renews on the 1st. The new documents are in your account."],
  ["The Overstory is due back", "library", "The Overstory is due back on the 30th. You can renew it once if nobody is waiting."],
  ["Re: Winter boiler service", "sam", "The engineer can come earlier, at 8. Let me know if that is too soon."],
  ["Garden waste collection", "anna", "The garden waste collection moves to Fridays from next week."],
  ["Your order has shipped", "shopright", "Your order left the warehouse today. It should arrive within two working days."],
  ["Re: Photos from the lake", "anna", "I found two more from the walk. I will add them to the folder."],
  ["Kitchen lighting", "maria", "The pendant lights are on offer until Sunday. Do you want me to order three?"],
];

/** @type {[string, string, string, any?][]} */
const SENT = [
  ["Re: Kitchen quote and timeline", "maria", "Thanks, the quote looks good. Can you confirm the start date and send the deposit invoice?"],
  ["Thanks for the lake photos", "anna", "These are lovely, especially the sunset ones. I will print a couple for the kitchen."],
  ["Re: Saturday hike", "dev", "Saturday works. I will meet you at the usual spot at 7."],
  ["Library card renewal", "library", "Could you confirm what counts as proof of address for the renewal?"],
  ["Invoice question", "fastmail", "Could you check the November invoice? It looks like the storage charge was applied twice."],
  ["Fence measurements", "dev", "The garden is 12 metres along the back wall. I have marked the posts."],
  ["Re: Holiday let deposit", "sam", "The deposit is on its way. I will send the signed agreement tomorrow."],
  ["Kitchen start date", "maria", "The 21st is fine. Please send the schedule when you have it."],
  ["Boiler service booking", "sam", "Can we move the service to the 26th? Mornings are best."],
  ["Tax papers", "fastmail", "Please send the 2025 statement as a PDF. The post copy never arrived."],
  ["Climbing gym membership", "climbgym", "Please pause my membership for December. I will restart in January."],
  ["Overstory hold", "library", "Please keep the hold until Friday. I will collect it after work."],
];

/** @type {[string, string, string, any?][]} */
const PROJECTS = [
  ["Team offsite plan", "maria", "I booked the room for the 14th. Can you send the agenda by Wednesday?", { event: "offsite", when: at(11, 10, 11, 0) }],
  ["Kitchen renovation budget", "maria", "The revised budget is in the shared sheet. The total is still under the limit."],
  ["Garden fence plan", "dev", "The plan and the panel sizes are attached. I can start on the 14th.", { attachments: ["budget.xlsx"], when: at(10, 12, 9, 0) }],
  ["Holiday let paperwork", "sam", "The signed agreement is attached. The deposit clears on Friday.", { attachments: ["lease-signed.pdf"], when: at(10, 30, 16, 0) }],
  ["Street party notes", "anna", "Here is what we agreed: tables at 2, food at 3, music from 5."],
  ["Boiler replacement quotes", "sam", "Two quotes came back. The second one includes the flue work."],
  ["Tax return checklist", "maria", "The checklist is updated for 2025. The deadline is the end of January."],
  ["Loft insulation", "dev", "The insulation quote is 40 percent cheaper if we do it with the fence work."],
  ["Library reading list", "library", "The winter reading list is out. The Overstory is on it."],
  ["Autumn clean-up", "anna", "The skip arrives on the 20th. Please put garden waste in the far corner."],
];

/** @type {[string, string, string, any?][]} */
const RECEIPTS = [
  ["Rail tickets for November", "railco", "Your tickets are attached. The quiet coach is at the front of the train.", { attachments: ["tickets.pdf"], when: at(10, 3, 7, 30), event: "rail" }],
  ["Your ShopRight receipt", "shopright", "Thanks for your order. The receipt is attached for your records.", { when: at(11, 11, 12, 0) }],
  ["Fastmail invoice for October", "fastmail", "Your October invoice is attached. Payment will be taken on the 1st.", { when: at(11, 1, 6, 0) }],
  ["Climbing gym payment", "climbgym", "Your monthly payment was received. Your membership is active until December.", { when: at(11, 8, 8, 0) }],
  ["City Library fine", "library", "A fine of 2.50 was added to your account. You can pay it at the desk.", { when: at(10, 12, 10, 0) }],
  ["Garden centre receipt", "shopright", "Your garden centre order is confirmed. Collect from the yard after 10.", { when: at(10, 6, 9, 0) }],
];

const OFFSETS = {
  Inbox: [0, 1, 3, 5, 6, 8, 10, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 42, 45, 48, 51, 54, 57, 60, 63, 66, 69, 72, 75, 78, 81, 84],
  Sent: [0, 2, 4, 7, 9, 12, 15, 18, 21, 25, 29, 33],
  Projects: [0, 3, 6, 10, 14, 18, 23, 28, 34, 40],
  Receipts: [0, 5, 10, 18, 30, 45],
};
const BASE = { Inbox: at(11, 27, 9, 0), Sent: at(11, 26, 10, 0), Projects: at(11, 20, 9, 0), Receipts: at(11, 25, 11, 0) };

function dateFor(folder, index) {
  const offset = OFFSETS[folder][index] ?? index * 3;
  return BASE[folder] - offset * DAY + (index % 5) * 17 * MINUTE;
}

const REPLIES = [
  "Thanks for the update. That works for me.",
  "Sounds good. Let me know if anything changes.",
  "Perfect, I will take care of it.",
  "Thanks, I will check and get back to you.",
];

const KITCHEN_HTML = "<p>Hi Maria,</p><p>Thanks for the call. I attached the revised quote and the timeline for the week of the 7th.</p><p>Let me know if the start date still works.</p><p>Best,<br>Maria Chen</p>";

function attachmentBytes(names) {
  return (names || []).reduce((total, name) => total + (ATTACHMENTS[name]?.size || 0), 0);
}

function buildMessages(mb) {
  let nextId = 1;
  let nextAttachment = 1;
  /** Event key -> the newest message id that carries its invite. */
  const eventMessages = {};

  const addAttachment = (messageId, name) => {
    const file = ATTACHMENTS[name];
    if (!file) return;
    mb.attachments.push({
      id: nextAttachment++, message_id: messageId, part_path: `1.${nextAttachment}`,
      name, mime: file.mime, size: file.size, blake3: file.hash, inline: false, has_thumb: Boolean(file.thumb),
    });
  };

  for (const [folder, seeds] of /** @type {[string, any[]][]} */ ([
    ["Inbox", INBOX], ["Sent", SENT], ["Projects", PROJECTS], ["Receipts", RECEIPTS],
  ])) {
    seeds.forEach((seed, index) => {
      const [subject, who, text, opts = {}] = seed;
      const person = SENDERS[who];
      const count = opts.n || 1;
      const thread = `t_${nextId}`;
      const newest = opts.when || dateFor(folder, index);
      for (let j = 0; j < count; j += 1) {
        const fromOwner = folder === "Sent" ? j % 2 === 0 : j > 0;
        const from = fromOwner ? { name: OWNER_NAME, addr: mb.address } : { name: person[0], addr: person[1] };
        const to = fromOwner ? [{ name: person[0], addr: person[1] }] : [{ name: OWNER_NAME, addr: mb.address }];
        const body = j === 0 ? text : REPLIES[(index + j) % REPLIES.length];
        const id = nextId++;
        const size = 18_000 + ((index * 7919 + j * 977) % 90_000) + (j === 0 ? attachmentBytes(opts.attachments) : 0);
        mb.messages.push({
          id, folder, uid: 1000 + index * 10 + j, thread, subject,
          from_name: from.name, from_addr: from.addr, to, cc: [],
          date: newest - j * 3 * HOUR - (j ? (index % 4) * 7 * MINUTE : 0),
          snippet: body.slice(0, 160), text: body,
          html: j === 0 && opts.html ? KITCHEN_HTML : null,
          seen: j === 0 ? !opts.unread : true,
          size, has_attachments: j === 0 && Boolean(opts.attachments?.length),
          list_id: "", list_unsubscribe: "", left_folder_at: null,
        });
        if (j === 0) {
          for (const name of opts.attachments || []) addAttachment(id, name);
          if (opts.event) eventMessages[opts.event] = id;
        }
      }
    });
  }

  buildLeft(mb, nextId, eventMessages);
  return eventMessages;
}

// ── 214 messages that left their folders ───────────────────────────────────
const LEFT_SENDERS = [
  ["Landlord", "landlord@orchard.example"],
  ["Dev Patel", "dev@patelbuilds.example"],
  ["Northway Bank", "statements@northway.example"],
  ["Sam Okafor", "sam@okafor.example"],
  ["City Library", "hello@library.example"],
  ["Anna Lindqvist", "anna@lindqvist.example"],
  ["Fastmail", "billing@fastmail.example"],
  ["ShopRight", "orders@shopright.example"],
  ["Climbing Gym", "hello@climbgym.example"],
  ["Rail Co", "tickets@railco.example"],
];

const LEFT_SUBJECTS = [
  ["Notice of rent change", "The rent changes from the next quarter. The new amount is in the letter."],
  ["Old trip plan", "The itinerary for the old trip. Nothing here is still booked."],
  ["Statement, August", "Your August statement is ready. The balance is shown in your account."],
  ["Re: Lease draft", "The draft lease with the changes we discussed. Let me know if anything is missing."],
  ["Your order has shipped", "This order was delivered months ago. The tracking number no longer works."],
  ["Climbing gym schedule", "The old timetable. The classes moved to a new building."],
  ["Invoice from last year", "An old invoice, kept for your records."],
  ["Library reminder", "This reminder is for a book that has since been returned."],
  ["Holiday photos", "Photos from the old trip. The full set is in the shared folder."],
  ["Fence quote", "An old quote for the garden fence, before the sizes changed."],
];

const LEFT_FOLDERS = ["Inbox", "Sent", "Projects", "Receipts", "Archive"];

const LEFT_FIXED = [
  { from_name: "Landlord", from_addr: "landlord@orchard.example", subject: "Notice of rent change", text: "The rent changes from the next quarter. The new amount is in the letter.", folder: "Inbox", left_at: at(10, 3, 9, 0) },
  { from_name: "Dev Patel", from_addr: "dev@patelbuilds.example", subject: "Old trip plan", text: "The itinerary for the old trip. Nothing here is still booked.", folder: "Archive", left_at: at(9, 18, 9, 0) },
  { from_name: "Northway Bank", from_addr: "statements@northway.example", subject: "Statement, August", text: "Your August statement is ready. The balance is shown in your account.", folder: "Inbox", left_at: at(9, 2, 9, 0) },
  { from_name: "Sam Okafor", from_addr: "sam@okafor.example", subject: "Re: Lease draft", text: "The draft lease with the changes we discussed. Let me know if anything is missing.", folder: "Sent", left_at: at(8, 22, 9, 0) },
];

function buildLeft(mb, startId, eventMessages) {
  const rows = LEFT_FIXED.slice();
  for (let i = 0; rows.length < 214; i += 1) {
    const [name, addr] = LEFT_SENDERS[i % LEFT_SENDERS.length];
    const [subject, text] = LEFT_SUBJECTS[i % LEFT_SUBJECTS.length];
    const leftAt = at(8, 15, 9, 0) - Math.floor(i * 3.7) * DAY;
    rows.push({
      from_name: name, from_addr: addr, subject, text,
      folder: LEFT_FOLDERS[i % LEFT_FOLDERS.length],
      left_at: leftAt,
    });
  }
  let id = startId;
  rows.forEach((row, index) => {
    const date = row.left_at - 5 * DAY;
    mb.messages.push({
      id, folder: row.folder, uid: 5000 + index, thread: `t_left_${id}`, subject: row.subject,
      from_name: row.from_name, from_addr: row.from_addr,
      to: [{ name: OWNER_NAME, addr: mb.address }], cc: [],
      date, snippet: row.text.slice(0, 160), text: row.text, html: null, seen: true,
      size: 12_000 + ((index * 7919) % 300_000), has_attachments: false,
      list_id: "", list_unsubscribe: "", left_folder_at: row.left_at,
    });
    id += 1;
  });
  mb.next_message_id = id;
  mb.event_messages = eventMessages;
}

// ── Calendar events (seven, all in November 2026) ──────────────────────────
const EVENTS = [
  { key: "dentist", title: "Dentist 9:30", starts: at(11, 3, 9, 30), ends: at(11, 3, 10, 15), all_day: false, location: "Bright Smile Dental, 4 Market Street" },
  { key: "flight", title: "Flight to Oslo", starts: at(11, 6, 6, 40), ends: at(11, 6, 9, 40), all_day: false, location: "Gate B12, Terminal 2" },
  { key: "rail", title: "Rail tickets", starts: at(11, 9, 7, 15), ends: at(11, 9, 11, 30), all_day: false, location: "Oslo Central" },
  { key: "offsite", title: "Team offsite", starts: at(11, 14, 10, 0), ends: at(11, 14, 17, 0), all_day: false, location: "The Old Mill, Room 2" },
  { key: "kitchen", title: "Kitchen start", starts: at(11, 21, 8, 0), ends: at(11, 21, 12, 0), all_day: false, location: "12 Orchard Road" },
  { key: "hold", title: "Hold: library", starts: at(11, 27, 0, 0), ends: at(11, 27, 23, 59), all_day: true, location: "City Library" },
  { key: "hike", title: "Hike 7:00", starts: at(11, 28, 7, 0), ends: at(11, 28, 12, 0), all_day: false, location: "Ridge car park" },
];

function buildEvents(mb) {
  return EVENTS.map((event, index) => {
    const message = mb.messages.find((m) => m.id === mb.event_messages?.[event.key]);
    return {
      id: index + 1, title: event.title, starts: event.starts, ends: event.ends,
      all_day: event.all_day, location: event.location,
      message_id: message ? message.id : null, source: message ? message.subject : "",
    };
  });
}

// ── Subscriptions and storage rows ─────────────────────────────────────────
const MB = 1024 * 1024;

const SUBSCRIPTIONS = [
  { key: "news@dailybrief.example", name: "The Daily Brief", addr: "news@dailybrief.example", count: 1840, bytes: 212 * MB, last: null, ago: 2 * HOUR, unsubscribe_url: "https://example/unsub" },
  { key: "offers@shopright.example", name: "ShopRight Deals", addr: "offers@shopright.example", count: 1203, bytes: 388 * MB, last: null, ago: DAY + 2 * HOUR, unsubscribe_url: "https://shopright.example/unsubscribe" },
  { key: "hello@climbgym.example", name: "Climbing Gym", addr: "hello@climbgym.example", count: 311, bytes: 24 * MB, last: at(11, 20, 8, 0), ago: 0, unsubscribe_url: "https://climbgym.example/unsubscribe" },
  { key: "noreply@github.example", name: "GitHub notifications", addr: "noreply@github.example", count: 2790, bytes: 96 * MB, last: null, ago: 5 * HOUR, unsubscribe_url: null },
  { key: "news@library.example", name: "Local Library", addr: "news@library.example", count: 74, bytes: 3 * MB, last: at(11, 5, 10, 0), ago: 0, unsubscribe_url: "https://library.example/newsletter" },
];

const SENDER_ROWS = [
  { key: "offers@shopright.example", label: "ShopRight Deals", count: 1203, bytes: 388 * MB },
  { key: "news@dailybrief.example", label: "The Daily Brief", count: 1840, bytes: 212 * MB },
  { key: "maria@chenbuilds.example", label: "Maria Chen", count: 412, bytes: 190 * MB },
  { key: "noreply@github.example", label: "GitHub notifications", count: 2790, bytes: 96 * MB },
  { key: "anna@lindqvist.example", label: "Anna Lindqvist", count: 241, bytes: 88 * MB },
  { key: "dev@patelbuilds.example", label: "Dev Patel", count: 287, bytes: 61 * MB },
];

const YEAR_ROWS = [
  { key: "2026", label: "2026", count: 18240, bytes: 3400 * MB },
  { key: "2025", label: "2025", count: 12040, bytes: 2900 * MB },
  { key: "2024", label: "2024", count: 8110, bytes: 2300 * MB },
  { key: "2023", label: "2023", count: 4900, bytes: 1700 * MB },
  { key: "2022", label: "2022", count: 3010, bytes: 1200 * MB },
  { key: "2021", label: "2021", count: 1912, bytes: 900 * MB },
];

const FOLDER_ROWS = [
  { key: "Inbox", label: "Inbox", count: 12408, bytes: 6100 * MB },
  { key: "Sent", label: "Sent", count: 5120, bytes: 2100 * MB },
  { key: "Archive", label: "Archive", count: 24011, bytes: 1900 * MB },
  { key: "Projects", label: "Projects", count: 1330, bytes: 1300 * MB },
  { key: "Receipts", label: "Receipts", count: 861, bytes: 600 * MB },
  { key: "Junk", label: "Junk", count: 3911, bytes: 300 * MB },
];

// ── The world ──────────────────────────────────────────────────────────────
/** A complete email backup world. A scenario passes only what it changes. */
export function mailbakWorld(over = {}) {
  const mb = {
    state: "ready",
    credential: true,
    address: OWNER_ADDR,
    provider: "fastmail",
    provider_name: "Fastmail",
    signin: "app_password",
    host: "imap.fastmail.com",
    port: 993,
    security: "tls",
    schedule: "1h",
    paused: false,
    index_search: true,
    index_ocr: true,
    index_photos: true,
    problem: null,
    last_sync_at: null,
    sync_until: 0,
    removed: 0,
    removed_attachments: 0,
    file_bytes: 13314398208,
    reclaimable_bytes: 1181116006,
    staged: [],
    staged_senders: [],
    staged_left: false,
    tombstones: [],
    merges: [],
    device: null,
    folders: FOLDERS.map((folder) => ({ ...folder })),
    messages: [],
    attachments: [],
    events: [],
    people: PEOPLE.map((person) => ({
      ...person, addrs: person.addrs.slice(), per_year: person.per_year.slice(), often_with: person.often_with.slice(),
    })),
    subscriptions: SUBSCRIPTIONS.map((sub) => ({ ...sub })),
    sender_rows: SENDER_ROWS.map((row) => ({ ...row })),
    year_rows: YEAR_ROWS.map((row) => ({ ...row })),
    folder_rows: FOLDER_ROWS.map((row) => ({ ...row })),
    event_messages: {},
    next_message_id: 1,
  };
  buildMessages(mb);
  mb.events = buildEvents(mb);
  Object.assign(mb, over);
  return mb;
}

/** The world's mailbak, built on first use. A partial world.mailbak from a seed is filled in. */
export function mailbakOf(world) {
  if (!world.mailbak) {
    world.mailbak = mailbakWorld();
  } else if (!Array.isArray(world.mailbak.messages)) {
    world.mailbak = { ...mailbakWorld(), ...world.mailbak };
  }
  return world.mailbak;
}

/** Replace the world's mailbak (a scenario that wants a different starting state). */
export function seedMailbak(world, over = {}) {
  world.mailbak = mailbakWorld(over);
  return world.mailbak;
}
