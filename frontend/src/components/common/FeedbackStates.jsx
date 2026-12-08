import { AlertCircle, CheckCircle2, Inbox, Info } from "lucide-react";

export function LoadingState({ message = "Loading data...", rows = 3 }) {
  return (
    <div className="card stack-sm" role="status" aria-live="polite">
      <div className="row-wrap" style={{ justifyContent: "space-between" }}>
        <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
          {message}
        </span>
      </div>
      {Array.from({ length: rows }).map((_, idx) => (
        <div
          key={idx}
          className="skeleton"
          style={{ height: idx === 0 ? 18 : 34, width: "100%" }}
        />
      ))}
    </div>
  );
}

export function ErrorBanner({ error, title = "Operation failed", onRetry, onDismiss }) {
  if (!error) return null;
  const message =
    typeof error === "string" ? error : error.message || "Unexpected error";
  const code = typeof error === "object" && error.code ? error.code : null;
  const details =
    typeof error === "object" && Array.isArray(error.details)
      ? error.details
      : null;

  return (
    <div className="alert alert-error" role="alert">
      <div className="stack-sm" style={{ flex: 1 }}>
        <div className="row-wrap" style={{ gap: 8 }}>
          <AlertCircle size={16} />
          <strong>{title}</strong>
          {code ? <span className="badge badge-danger mono">{code}</span> : null}
        </div>
        <div>{message}</div>
        {details && details.length > 0 ? (
          <ul style={{ margin: "4px 0 0 18px", padding: 0 }}>
            {details.map((item, i) => (
              <li key={i}>
                {item.path ? <code className="mono">{item.path}: </code> : null}
                {item.message || JSON.stringify(item)}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="row-wrap">
        {onRetry ? (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
            Retry
          </button>
        ) : null}
        {onDismiss ? (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onDismiss}>
            Dismiss
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function NoticeBanner({ variant = "info", title, message, onDismiss }) {
  if (!message && !title) return null;
  const Icon = variant === "success" ? CheckCircle2 : Info;
  return (
    <div className={`alert alert-${variant}`}>
      <div className="row-wrap" style={{ gap: 8 }}>
        <Icon size={16} />
        <div>
          {title ? <strong style={{ marginRight: 6 }}>{title}</strong> : null}
          <span>{message}</span>
        </div>
      </div>
      {onDismiss ? (
        <button type="button" className="btn btn-secondary btn-sm" onClick={onDismiss}>
          Close
        </button>
      ) : null}
    </div>
  );
}

export function EmptyState({
  title = "No records found",
  description = "Adjust your filters or upload statements to get started.",
  action = null,
}) {
  return (
    <div className="card empty-state">
      <div style={{ display: "inline-flex", marginBottom: 10, color: "var(--text-muted)" }}>
        <Inbox size={32} />
      </div>
      <h3 style={{ margin: "0 0 6px", fontSize: 16 }}>{title}</h3>
      <p style={{ margin: "0 auto", maxWidth: 460, fontSize: 13 }}>{description}</p>
      {action ? <div style={{ marginTop: 14 }}>{action}</div> : null}
    </div>
  );
}
