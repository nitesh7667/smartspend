import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../../auth/AuthContext.jsx";
import { AuthShell, GoogleOAuthButton } from "../../components/auth/AuthShell.jsx";
import { sanitizeReturnTo } from "../../utils/authRedirect.js";

export function LoginPage() {
  const { login, providers, sessionNotice, clearSessionNotice } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  const returnTo = sanitizeReturnTo(location.state?.from, "/dashboard");

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    clearSessionNotice();

    if (!email.trim() || !password) {
      setError("Please enter both your email address and password.");
      return;
    }

    setSubmitting(true);
    try {
      await login({ email: email.trim(), password, rememberMe });
      navigate(returnTo, { replace: true });
    } catch (err) {
      setError(err?.message || "Unable to sign in. Please check your credentials.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="Sign in to SmartSpend"
      subtitle="Access your financial statements, reconciliation, and analytics workspace."
      footer={
        <span>
          New to SmartSpend? <Link to="/register" state={{ from: returnTo }} className="auth-link">Create an account</Link>
        </span>
      }
    >
      {sessionNotice ? (
        <div className="auth-alert auth-alert-warning" role="status">
          {sessionNotice}
        </div>
      ) : null}

      {error ? (
        <div className="auth-alert auth-alert-error" role="alert">
          {error}
        </div>
      ) : null}

      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        <div className="form-field">
          <label className="form-label" htmlFor="login-email">Email address</label>
          <input
            id="login-email"
            type="email"
            autoComplete="email"
            className="input"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            required
          />
        </div>

        <div className="form-field">
          <div className="auth-label-row">
            <label className="form-label" htmlFor="login-password">Password</label>
            <Link to="/forgot-password" className="auth-link-subtle">Forgot password?</Link>
          </div>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            className="input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter your password"
            required
          />
        </div>

        <label className="auth-checkbox-label">
          <input
            type="checkbox"
            checked={rememberMe}
            onChange={(e) => setRememberMe(e.target.checked)}
          />
          <span>Keep me signed in for 30 days (standard session lasts 7 days)</span>
        </label>

        <button type="submit" className="btn btn-primary auth-submit-btn" disabled={submitting}>
          {submitting ? "Signing in..." : "Sign in"}
        </button>
      </form>

      {providers.google ? (
        <>
          <div className="auth-divider"><span>or</span></div>
          <GoogleOAuthButton returnTo={returnTo} disabled={submitting} />
        </>
      ) : null}
    </AuthShell>
  );
}
