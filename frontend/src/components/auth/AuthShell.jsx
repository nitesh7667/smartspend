import { Link } from "react-router-dom";
import { Wallet } from "lucide-react";
import { buildGoogleOAuthStartUrl } from "../../api/auth.api.js";
import { sanitizeReturnTo } from "../../utils/authRedirect.js";

export function GoogleMarkIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.49 12.27c0-.79-.07-1.55-.2-2.27H12v4.3h6.44a5.5 5.5 0 0 1-2.39 3.61v3h3.87c2.26-2.08 3.57-5.15 3.57-8.64Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.07 7.93-2.9l-3.87-3a7.17 7.17 0 0 1-10.66-3.76H1.41v3.09A12 12 0 0 0 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.4 14.34a7.2 7.2 0 0 1 0-4.68V6.57H1.41a12 12 0 0 0 0 10.86l3.99-3.09Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.41 6.57l3.99 3.09A7.17 7.17 0 0 1 12 4.75Z"
      />
    </svg>
  );
}

export function GoogleOAuthButton({ returnTo = "/dashboard", disabled = false, label = "Continue with Google" }) {
  const safeTarget = sanitizeReturnTo(returnTo, "/dashboard");

  const handleClick = () => {
    window.location.assign(buildGoogleOAuthStartUrl(safeTarget));
  };

  return (
    <button
      type="button"
      className="btn btn-secondary auth-google-btn"
      onClick={handleClick}
      disabled={disabled}
    >
      <GoogleMarkIcon />
      <span>{label}</span>
    </button>
  );
}

export function AuthShell({ title, subtitle, footer, children }) {
  return (
    <div className="auth-page">
      <div className="auth-card card">
        <div className="card-body auth-card-body">
          <div className="auth-brand">
            <Link to="/login" className="brand-mark auth-brand-link">
              <span className="brand-icon">
                <Wallet size={18} />
              </span>
              <span>SmartSpend</span>
            </Link>
            <span className="badge badge-neutral">Deterministic Ledger</span>
          </div>

          <div className="auth-header">
            <h1 className="auth-title">{title}</h1>
            {subtitle ? <p className="auth-subtitle">{subtitle}</p> : null}
          </div>

          {children}

          {footer ? <div className="auth-footer">{footer}</div> : null}
        </div>
      </div>
    </div>
  );
}
