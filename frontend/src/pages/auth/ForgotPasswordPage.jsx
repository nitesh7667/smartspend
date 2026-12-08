import { useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../../auth/AuthContext.jsx";
import { AuthShell } from "../../components/auth/AuthShell.jsx";

export function ForgotPasswordPage() {
  const { forgotPassword } = useAuth();
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submittedMessage, setSubmittedMessage] = useState("");
  const [error, setError] = useState("");

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    setSubmittedMessage("");

    if (!email.trim()) {
      setError("Please enter your account email address.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await forgotPassword({ email: email.trim() });
      setSubmittedMessage(
        res?.message ||
          "If an account with that email exists, password reset instructions have been issued."
      );
    } catch (err) {
      setError(err?.message || "Unable to submit password reset request.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="Reset your password"
      subtitle="Enter your email address to request a single-use password reset token."
      footer={
        <div className="auth-footer-links">
          <Link to="/login" className="auth-link">Back to sign in</Link>
          <Link to="/reset-password" className="auth-link-subtle">Have a reset token?</Link>
        </div>
      }
    >
      {error ? (
        <div className="auth-alert auth-alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {submittedMessage ? (
        <div className="auth-alert auth-alert-success" role="status">
          <div>{submittedMessage}</div>
          <div style={{ marginTop: 8 }}>
            <Link to="/reset-password" className="auth-link">
              Proceed to enter reset token
            </Link>
          </div>
        </div>
      ) : null}

      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        <div className="form-field">
          <label className="form-label" htmlFor="forgot-email">Email address</label>
          <input
            id="forgot-email"
            type="email"
            autoComplete="email"
            className="input"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            required
          />
        </div>

        <button type="submit" className="btn btn-primary auth-submit-btn" disabled={submitting}>
          {submitting ? "Requesting reset..." : "Send reset instructions"}
        </button>
      </form>
    </AuthShell>
  );
}
