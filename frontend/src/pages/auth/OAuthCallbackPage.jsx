import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "../../auth/AuthContext.jsx";
import { AuthShell } from "../../components/auth/AuthShell.jsx";
import { LoadingState } from "../../components/common/FeedbackStates.jsx";
import { mapOAuthErrorMessage, sanitizeReturnTo } from "../../utils/authRedirect.js";

export function OAuthCallbackPage() {
  const { restoreSession } = useAuth();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const statusParam = searchParams.get("status");
  const errorParam = searchParams.get("error");
  const rawReturnTo = searchParams.get("returnTo");

  const [errorMessage, setErrorMessage] = useState(
    errorParam ? mapOAuthErrorMessage(errorParam) : ""
  );

  useEffect(() => {
    let active = true;

    if (errorParam) {
      setErrorMessage(mapOAuthErrorMessage(errorParam));
      return () => {
        active = false;
      };
    }

    if (statusParam !== "success") {
      setErrorMessage("Missing OAuth completion status. Please sign in again.");
      return () => {
        active = false;
      };
    }

    const safeTarget = sanitizeReturnTo(rawReturnTo, "/dashboard");

    restoreSession()
      .then((user) => {
        if (!active) return;
        if (user) {
          navigate(safeTarget, { replace: true });
        } else {
          setErrorMessage(
            "Unable to finalize your Google session. Ensure browser cookies are enabled and try again."
          );
        }
      })
      .catch(() => {
        if (active) {
          setErrorMessage("Failed to restore authenticated session after Google callback.");
        }
      });

    return () => {
      active = false;
    };
  }, [errorParam, statusParam, rawReturnTo, restoreSession, navigate]);

  return (
    <AuthShell
      title={errorMessage ? "Google sign-in not completed" : "Completing Google sign-in"}
      subtitle={
        errorMessage
          ? "Review the details below and return to the sign-in screen."
          : "Verifying your session credentials securely..."
      }
      footer={
        <Link to="/login" className="auth-link">Return to sign in</Link>
      }
    >
      {errorMessage ? (
        <div className="auth-alert auth-alert-error" role="alert">
          <div>{errorMessage}</div>
          <div style={{ marginTop: 12 }}>
            <Link to="/login" className="btn btn-primary" style={{ display: "inline-flex" }}>
              Back to Sign in
            </Link>
          </div>
        </div>
      ) : (
        <LoadingState message="Finalizing authenticated session..." />
      )}
    </AuthShell>
  );
}
