import { InfoHint } from "./ui/Tooltip.jsx";

const PRICING_ROWS = [
  { label: "Storage", value: "$8 / terabyte / month" },
  { label: "Minimum a month", value: "$3 per Luna, once it stores something" },
  { label: "Downloads", value: "Free up to 3× what this Luna stores" },
  { label: "Extra download traffic", value: "$0.01 / GB" },
];

/**
 * Scannable pricing rows — label left, value right, one line per row.
 * @param {{ surface?: "primary"|"secondary", className?: string }} props
 */
export function BackupPricingTable({ surface = "secondary", className = "" }) {
  return (
    <section className={`space-y-3 ${className}`.trim()} aria-labelledby="backup-pricing-heading">
      <div className="flex items-center gap-2">
        <h4 id="backup-pricing-heading" className="font-mono text-xs text-foreground">Pricing for this Luna</h4>
        <InfoHint
          surface={surface}
          delayMs={0}
          label="How cloud backup pricing works"
          content="We bill your average storage over the month, not one day. You pay nothing until you store something."
        />
      </div>
      <div
        className="rounded-large-element border border-border overflow-hidden"
        data-testid="backup-pricing-table"
      >
        <table className="w-full table-fixed text-sm">
          <colgroup>
            <col className="w-[42%]" />
            <col className="w-[58%]" />
          </colgroup>
          <tbody>
            {PRICING_ROWS.map((row, index) => (
              <tr
                key={row.label}
                className={index < PRICING_ROWS.length - 1 ? "border-b border-border" : ""}
              >
                <th
                  scope="row"
                  className="px-4 py-3 text-left font-normal align-middle break-words"
                >
                  {row.label}
                </th>
                <td
                  className={`px-4 py-3 text-right align-middle break-words font-mono`}
                >
                  {row.value}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-sm text-foreground" data-testid="backup-pricing-tax">
        Prices are per Luna, in US dollars before tax. Sales tax or VAT is added where it applies, and Stripe's payment page may show your own currency.
      </p>
    </section>
  );
}
