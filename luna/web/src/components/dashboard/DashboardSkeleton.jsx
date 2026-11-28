import Card from "@libreloom/ui/components/cards/Card.jsx";

/**
 * Stands in for the Dashboard's sections while its first reads answer. The two blocks mirror the
 * page's two rows (a full-width strip, then two columns), so the real sections replace them
 * without the page changing height much.
 */
export default function DashboardSkeleton() {
  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="dashboard-skeleton"
      className="flex flex-col gap-8 px-8"
    >
      <span className="sr-only">Loading your dashboard</span>
      <div className="grid grid-cols-1 gap-8 md:grid-cols-2" aria-hidden="true">
        {[0, 1].map((key) => (
          <Card key={key} className="min-h-40 motion-safe:animate-pulse">
            <div className="space-y-3">
              <div className="h-5 w-1/3 rounded-pill surface-primary" />
              <div className="h-4 w-2/3 rounded-pill surface-primary" />
              <div className="h-4 w-1/2 rounded-pill surface-primary" />
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
