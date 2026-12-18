import { useMemo, useState } from "react";
import { EyeOff, Image as ImageIcon } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/** What the frame may load when the reader has not asked for anything. */
const BLOCKED_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";

/** The attribute the server parks a web image's address in (`mime.rs`). */
const WEB_IMAGE_ATTR = "data-remote-src";

/** The message's own inline pictures plus the origins it points at. */
function policyFor(origins) {
  return `default-src 'none'; style-src 'unsafe-inline'; img-src ${["data:", ...origins].join(" ")}`;
}

/**
 * The address an image would be loaded from, or null when the parked value is
 * not a plain web address. The scheme check is the second wall: the policy
 * below only ever names origins this function accepted.
 *
 * @param {string | null} value
 * @returns {URL | null}
 */
function webAddress(value) {
  const raw = (value || "").trim();
  if (!raw) return null;
  const absolute = raw.startsWith("//") ? `https:${raw}` : raw;
  let url;
  try {
    url = new URL(absolute);
  } catch {
    return null;
  }
  return url.protocol === "https:" || url.protocol === "http:" ? url : null;
}

/**
 * The document the frame renders: the sanitized message behind a policy.
 *
 * Without web images the policy allows nothing from the network, so the
 * addresses parked in `data-remote-src` stay inert. With them, every parked
 * address becomes a `src` again and the policy names exactly the origins
 * those pictures use, so any other address in the body still cannot load.
 * Scripts stay impossible either way: the frame is sandboxed and the policy
 * has no script source.
 *
 * @param {string} html
 * @param {boolean} webImages
 * @returns {string}
 */
function frameDocument(html, webImages = false) {
  if (!webImages) {
    return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${BLOCKED_POLICY}">${html}`;
  }

  const doc = new DOMParser().parseFromString(html, "text/html");
  const origins = new Set();
  for (const image of doc.querySelectorAll(`img[${WEB_IMAGE_ATTR}]`)) {
    const url = webAddress(image.getAttribute(WEB_IMAGE_ATTR));
    image.removeAttribute(WEB_IMAGE_ATTR);
    if (!url) continue;
    origins.add(url.origin);
    image.setAttribute("src", url.href);
    image.setAttribute("referrerpolicy", "no-referrer");
  }
  const meta = doc.createElement("meta");
  meta.setAttribute("http-equiv", "Content-Security-Policy");
  meta.setAttribute("content", policyFor(origins));
  doc.head.prepend(meta);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

/**
 * How many pictures in this message come from the web.
 *
 * @param {string} html
 * @returns {number}
 */
function webImageCount(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return doc.querySelectorAll(`img[${WEB_IMAGE_ATTR}]`).length;
}

/**
 * One message body. Luna stores a plain-text version and, when the message
 * had one, a sanitized HTML version. HTML is shown in a fully sandboxed
 * frame: it can never run scripts, and it reaches the network only for the
 * pictures this message itself points at, after the reader asks for them.
 *
 * A picture hosted on the web stays hidden until the reader presses Load
 * images, because loading one tells the sender the message was opened. The
 * frame has a fixed height and scrolls inside, so a long message does not
 * make the reading pane jump.
 *
 * @param {{
 *   html?: string | null,
 *   text?: string | null,
 * }} props
 */
export default function MessageBody({ html, text }) {
  // The body the reader switched images on for. Comparing it to `html` means
  // the next message starts hidden without an effect or a key.
  const [loadedFor, setLoadedFor] = useState(/** @type {string | null} */ (null));
  const webImages = useMemo(
    () => (html?.includes(WEB_IMAGE_ATTR) ? webImageCount(html) : 0),
    [html],
  );
  const loaded = html != null && loadedFor === html;
  const frameDoc = useMemo(
    () => (html ? frameDocument(html, loaded) : ""),
    [html, loaded],
  );

  if (!html) {
    return <pre className="whitespace-pre-wrap font-sans text-sm">{text || ""}</pre>;
  }

  const picture = webImages === 1 ? "image" : "images";
  const verb = webImages === 1 ? "is" : "are";

  return (
    <div className="space-y-2">
      {webImages > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm">
            {webImages} {picture} from the web {verb} {loaded ? "loaded" : "hidden"}.
          </p>
          {loaded ? (
            <Button
              variant="outline"
              size="sm"
              surface="primary"
              onClick={() => setLoadedFor(null)}
            >
              <EyeOff size={ICON_SIZE.sm} aria-hidden="true" />
              Hide images
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              surface="primary"
              onClick={() => setLoadedFor(html)}
              hint={{
                label: "Loading images",
                content:
                  "A sender can use an image to learn when a message is opened.",
              }}
            >
              <ImageIcon size={ICON_SIZE.sm} aria-hidden="true" />
              Load images
            </Button>
          )}
        </div>
      ) : null}
      <iframe
        sandbox=""
        srcDoc={frameDoc}
        referrerPolicy="no-referrer"
        title="Message"
        className="h-[60vh] min-h-[240px] w-full rounded-large-element surface-secondary"
      />
    </div>
  );
}
