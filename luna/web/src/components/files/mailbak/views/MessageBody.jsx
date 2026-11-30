/**
 * One message body. Luna stores a plain-text version and, when the message
 * had one, a sanitized HTML version. HTML is shown in a fully sandboxed
 * frame: it can never run scripts or reach the network from this page. The
 * frame has a fixed height and scrolls inside, so a long message does not
 * make the reading pane jump.
 *
 * @param {{
 *   html?: string | null,
 *   text?: string | null,
 * }} props
 */
export default function MessageBody({ html, text }) {
  if (html) {
    return (
      <div className="space-y-2">
        <p className="text-sm">Images from the web are not loaded.</p>
        <iframe
          sandbox=""
          srcDoc={html}
          title="Message"
          className="h-[60vh] min-h-[240px] w-full rounded-large-element surface-secondary"
        />
      </div>
    );
  }

  return <pre className="whitespace-pre-wrap font-sans text-sm">{text || ""}</pre>;
}
