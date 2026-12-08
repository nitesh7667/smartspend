import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../../auth/AuthContext.jsx";
import { AuthShell } from "../../components/auth/AuthShell.jsx";
import { LoadingState } from "../../components/common/FeedbackStates.jsx";

export function VerifyEmailPage() {
  const { verifyEmail, isAuthenticated } = useAuth();
  const [searchParams] = useSearchParams();
  const queryToken = searchParams.get("token") || "";

  const [token, setToken] = useState(queryToken);
  const [state, setState] = useState(queryToken ? "verifying" : "idle"); // "idle" | "verifying" | "verified" | "error"
  const [error, setError] = useState("");
  const autoVerifiedRef = useRef(null);

  const runVerification = useCallback(
    async (candidateToken) => {
      const cleanToken = String(candidateToken || "").trim();
      if (cleanToken.length < 16) {
        setState("error");
        setError("Verification token is invalid or too short.");
        return;
      }
      setState("verifying");
      setError("");
      try {
        await verifyEmail(cleanToken);
        setState("verified");
      } catch (err) {
        setState("error");
        setError(err?.message || "Email verification failed. The token may be invalid or expired.");
      }
    },
    [verifyEmail]
  );

  useEffect(() => {
    if (!queryToken) return;
    if (autoVerifiedRef.current === queryToken) return;
    autoVerifiedRef.current = queryToken;
    runVerification(queryToken);
  }, [queryToken, runVerification]);

  function handleSubmit(e) {
    e.preventDefault();
    runVerification(token);
  }

  return (
    <AuthShell
      title="Verify your email address"
      subtitle="Email verification confirms ownership of your address before linking external providers."
      footer={
        isAuthenticated ? (
          <Link to="/account" className="auth-link">Go to Account Profile</Link>
        ) : (
          <Link to="/login" className="auth-link">Proceed to Sign in</Link>
        )
      }
    >
      {state === "verifying" ? (
        <LoadingState message="Verifying your email token..." />
      ) : null}

      {state === "verified" ? (
        <div className="auth-alert auth-alert-success" role="status">
          <div>Your email address has been verified successfully.</div>
          <div style={{ marginTop: 10 }}>
            <Link
              to={isAuthenticated ? "/dashboard" : "/login"}
              className="btn btn-primary"
              style={{ display: "inline-flex" }}
            >
              {isAuthenticated ? "Continue to Dashboard" : "Sign in to SmartSpend"}
            </Link>
          </div>
        </div>
      ) : null}

      {state === "error" && error ? (
        <div className="auth-alert auth-alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {state !== "verified" && state !== "verifying" ? (
        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          <div className="form-field">
            <label className="form-label" htmlFor="verify-token">Verification token</label>
            <input
              id="verify-token"
              type="text"
              className="input mono"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Paste your email verification token"
              required
            />
          </div>
          <button type="submit" className="btn btn-primary auth-submit-btn">
            Verify email
          </button>
        </form>
      ) : null}
    </AuthShell>
  );
}
