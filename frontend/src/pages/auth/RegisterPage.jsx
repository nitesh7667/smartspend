import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../../auth/AuthContext.jsx";
import { AuthShell, GoogleOAuthButton } from "../../components/auth/AuthShell.jsx";
import { sanitizeReturnTo, validatePasswordClient } from "../../utils/authRedirect.js";

const CURRENCY_OPTIONS = ["INR", "USD", "EUR", "GBP", "AUD", "CAD", "SGD"];

export function RegisterPage() {
  const { register, providers, clearSessionNotice } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  const returnTo = sanitizeReturnTo(location.state?.from, "/dashboard");

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [defaultCurrency, setDefaultCurrency] = useState("INR");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    clearSessionNotice();

    if (!email.trim()) {
      setError("Please enter a valid email address.");
      return;
    }

    const strength = validatePasswordClient(password);
    if (!strength.valid) {
      setError(`Password requirements: ${strength.errors.join(", ")}.`);
      return;
    }

    if (password !== confirmPassword) {
      setError("Password confirmation does not match.");
      return;
    }

    setSubmitting(true);
    try {
      const result = await register({
        name: name.trim() || undefined,
        email: email.trim(),
        password,
        defaultCurrency,
      });
      navigate(returnTo, {
        replace: true,
        state: result.emailVerificationRequired
          ? { registrationNotice: "Account created. Verify your email address when convenient from your verification link." }
          : undefined,
      });
    } catch (err) {
      const detailList = err?.details?.errors;
      setError(
        Array.isArray(detailList) && detailList.length > 0
          ? detailList.join(" ")
          : err?.message || "Registration failed."
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="Create your SmartSpend account"
      subtitle="Start tracking statements with private per-user accounting isolation."
      footer={
        <span>
          Already have an account? <Link to="/login" state={{ from: returnTo }} className="auth-link">Sign in</Link>
        </span>
      }
    >
      {error ? (
        <div className="auth-alert auth-alert-error" role="alert">
          {error}
        </div>
      ) : null}

      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        <div className="form-field">
          <label className="form-label" htmlFor="reg-name">Full name (optional)</label>
          <input
            id="reg-name"
            type="text"
            autoComplete="name"
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Alex Morgan"
            maxLength={120}
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="reg-email">Email address</label>
          <input
            id="reg-email"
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
          <label className="form-label" htmlFor="reg-currency">Preferred display currency</label>
          <select
            id="reg-currency"
            className="select"
            value={defaultCurrency}
            onChange={(e) => setDefaultCurrency(e.target.value)}
          >
            {CURRENCY_OPTIONS.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="reg-password">Password</label>
          <input
            id="reg-password"
            type="password"
            autoComplete="new-password"
            className="input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Min 8 chars with A-Z, a-z, 0-9"
            required
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="reg-confirm">Confirm password</label>
          <input
            id="reg-confirm"
            type="password"
            autoComplete="new-password"
            className="input"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            placeholder="Repeat your password"
            required
          />
        </div>

        <button type="submit" className="btn btn-primary auth-submit-btn" disabled={submitting}>
          {submitting ? "Creating account..." : "Create account"}
        </button>
      </form>

      {providers.google ? (
        <>
          <div className="auth-divider"><span>or</span></div>
          <GoogleOAuthButton returnTo={returnTo} disabled={submitting} label="Sign up with Google" />
        </>
      ) : null}
    </AuthShell>
  );
}
