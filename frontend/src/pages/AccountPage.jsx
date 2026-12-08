import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ShieldCheck, KeyRound, LogOut, MailCheck, AlertCircle } from "lucide-react";
import { useAuth } from "../auth/AuthContext.jsx";
import { StatusBadge } from "../components/common/StatusBadge.jsx";
import { formatDate } from "../utils/formatters.js";
import { validatePasswordClient } from "../utils/authRedirect.js";

export function AccountPage() {
  const { user, changePassword, logout } = useAuth();
  const navigate = useNavigate();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [signingOut, setSigningOut] = useState(false);

  const hasPassword = Boolean(user?.hasPassword);
  const linkedProviders = Array.isArray(user?.providers) ? user.providers : [];

  async function handlePasswordSubmit(e) {
    e.preventDefault();
    setPasswordError("");

    if (hasPassword && !currentPassword) {
      setPasswordError("Please enter your current password.");
      return;
    }

    const strength = validatePasswordClient(newPassword);
    if (!strength.valid) {
      setPasswordError(`Password requirements: ${strength.errors.join(", ")}.`);
      return;
    }

    if (newPassword !== confirmPassword) {
      setPasswordError("New password and confirmation do not match.");
      return;
    }

    setSavingPassword(true);
    try {
      await changePassword({
        ...(hasPassword ? { currentPassword } : {}),
        newPassword,
      });
      navigate("/login", { replace: true });
    } catch (err) {
      const detailList = err?.details?.errors;
      setPasswordError(
        Array.isArray(detailList) && detailList.length > 0
          ? detailList.join(" ")
          : err?.message || "Failed to update password."
      );
    } finally {
      setSavingPassword(false);
    }
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await logout();
      navigate("/login", { replace: true });
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="stack-lg">
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">
                <ShieldCheck size={16} style={{ verticalAlign: "text-bottom", marginRight: 6 }} />
                Account Profile
              </h2>
              <p className="card-subtitle">Authenticated user identity and tenant workspace settings.</p>
            </div>
            <StatusBadge
              status={user?.emailVerified ? "APPROVED" : "PENDING"}
              label={user?.emailVerified ? "Email Verified" : "Unverified Email"}
            />
          </div>

          <div className="card-body">
            <dl className="account-dl">
              <div className="account-dl-row">
                <dt>Name</dt>
                <dd>{user?.name || "Not provided"}</dd>
              </div>
              <div className="account-dl-row">
                <dt>Email</dt>
                <dd className="mono">{user?.email || "—"}</dd>
              </div>
              <div className="account-dl-row">
                <dt>Default Currency</dt>
                <dd>{user?.defaultCurrency || "INR"}</dd>
              </div>
              <div className="account-dl-row">
                <dt>Sign-in Methods</dt>
                <dd className="account-providers-cell">
                  {hasPassword ? <span className="badge badge-info">Email &amp; Password</span> : null}
                  {linkedProviders.map((prov) => (
                    <span key={prov} className="badge badge-neutral">
                      {prov === "GOOGLE" ? "Google OAuth 2.0" : prov}
                    </span>
                  ))}
                  {!hasPassword && linkedProviders.length === 0 ? "—" : null}
                </dd>
              </div>
              <div className="account-dl-row">
                <dt>Last Login</dt>
                <dd>{user?.lastLoginAt ? formatDate(user.lastLoginAt) : "Current session"}</dd>
              </div>
              <div className="account-dl-row">
                <dt>Member Since</dt>
                <dd>{user?.createdAt ? formatDate(user.createdAt) : "—"}</dd>
              </div>
            </dl>

            {!user?.emailVerified ? (
              <div className="auth-alert auth-alert-warning" style={{ marginTop: 16 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <div>Your email address has not been verified yet. Check the verification token issued at registration.</div>
                    <div style={{ marginTop: 6 }}>
                      <Link to="/verify-email" className="auth-link">Open email verification page</Link>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="account-verified-note">
                <MailCheck size={15} />
                <span>Verified email protects your account against third-party OAuth linking conflicts.</span>
              </div>
            )}

            <div className="account-signout-row">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleSignOut}
                disabled={signingOut}
              >
                <LogOut size={15} />
                <span>{signingOut ? "Signing out..." : "Sign out of this session"}</span>
              </button>
            </div>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">
                <KeyRound size={16} style={{ verticalAlign: "text-bottom", marginRight: 6 }} />
                {hasPassword ? "Change Password" : "Set Account Password"}
              </h2>
              <p className="card-subtitle">
                {hasPassword
                  ? "Updating your password revokes all active refresh sessions across browsers."
                  : "Set a password so you can also sign in with email and password alongside Google."}
              </p>
            </div>
          </div>

          <div className="card-body">
            {passwordError ? (
              <div className="auth-alert auth-alert-error" role="alert" style={{ marginBottom: 14 }}>
                {passwordError}
              </div>
            ) : null}

            <form className="auth-form" onSubmit={handlePasswordSubmit} noValidate>
              {hasPassword ? (
                <div className="form-field">
                  <label className="form-label" htmlFor="acct-cur-pw">Current password</label>
                  <input
                    id="acct-cur-pw"
                    type="password"
                    autoComplete="current-password"
                    className="input"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="Enter current password"
                    required
                  />
                </div>
              ) : null}

              <div className="form-field">
                <label className="form-label" htmlFor="acct-new-pw">New password</label>
                <input
                  id="acct-new-pw"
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
                <label className="form-label" htmlFor="acct-conf-pw">Confirm new password</label>
                <input
                  id="acct-conf-pw"
                  type="password"
                  autoComplete="new-password"
                  className="input"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Repeat new password"
                  required
                />
              </div>

              <button type="submit" className="btn btn-primary" disabled={savingPassword}>
                {savingPassword
                  ? "Updating password..."
                  : hasPassword
                    ? "Change password"
                    : "Set password"}
              </button>
            </form>
          </div>
        </section>
      </div>
    </div>
  );
}
