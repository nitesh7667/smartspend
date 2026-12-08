import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../../auth/AuthContext.jsx";
import { AuthShell } from "../../components/auth/AuthShell.jsx";
import { validatePasswordClient } from "../../utils/authRedirect.js";

export function ResetPasswordPage() {
  const { resetPassword } = useAuth();
  const [searchParams] = useSearchParams();
  const initialToken = searchParams.get("token") || "";

  const [token, setToken] = useState(initialToken);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");

    const cleanToken = token.trim();
    if (cleanToken.length < 16) {
      setError("Please provide a valid password reset token.");
      return;
    }

    const strength = validatePasswordClient(newPassword);
    if (!strength.valid) {
      setError(`New password requirements: ${strength.errors.join(", ")}.`);
      return;
    }

    if (newPassword !== confirmPassword) {
      setError("Password confirmation does not match.");
      return;
    }

    setSubmitting(true);
    try {
      await resetPassword({ token: cleanToken, newPassword });
      setDone(true);
    } catch (err) {
      const detailList = err?.details?.errors;
      setError(
        Array.isArray(detailList) && detailList.length > 0
          ? detailList.join(" ")
          : err?.message || "Could not reset password. The token may be invalid or expired."
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="Set a new password"
      subtitle="Single-use reset tokens expire after 15 minutes and revoke active sessions upon reset."
      footer={
        <Link to="/login" className="auth-link">Return to sign in</Link>
      }
    >
      {error ? (
        <div className="auth-alert auth-alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {done ? (
        <div className="auth-alert auth-alert-success" role="status">
          <div>Your password has been reset successfully.</div>
          <div style={{ marginTop: 10 }}>
            <Link to="/login" className="btn btn-primary" style={{ display: "inline-flex" }}>
              Sign in with new password
            </Link>
          </div>
        </div>
      ) : (
        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          <div className="form-field">
            <label className="form-label" htmlFor="reset-token">Reset token</label>
            <input
              id="reset-token"
              type="text"
              className="input mono"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Paste your password reset token"
              required
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="reset-password">New password</label>
            <input
              id="reset-password"
              type="password"
              autoComplete="new-password"
              className="input"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Min 8 chars with A-Z, a-z, 0-9"
              required
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="reset-confirm">Confirm new password</label>
            <input
              id="reset-confirm"
              type="password"
              autoComplete="new-password"
              className="input"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Repeat new password"
              required
            />
          </div>

          <button type="submit" className="btn btn-primary auth-submit-btn" disabled={submitting}>
            {submitting ? "Updating password..." : "Reset password"}
          </button>
        </form>
      )}
    </AuthShell>
  );
}
