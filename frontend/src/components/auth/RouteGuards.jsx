import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../../auth/AuthContext.jsx";
import { LoadingState } from "../common/FeedbackStates.jsx";
import { sanitizeReturnTo } from "../../utils/authRedirect.js";

/**
 * Protects all private financial routes. Renders a loading screen while `/api/auth/refresh`
 * and `/api/auth/me` settle so financial pages never mount or fire API requests unauthenticated.
 */
export function ProtectedRoute() {
  const { status } = useAuth();
  const location = useLocation();

  if (status === "loading") {
    return (
      <div className="auth-boot-screen">
        <LoadingState message="Restoring your SmartSpend session..." />
      </div>
    );
  }

  if (status !== "authenticated") {
    const requestedPath = sanitizeReturnTo(
      `${location.pathname}${location.search}`,
      "/dashboard"
    );
    return <Navigate to="/login" state={{ from: requestedPath }} replace />;
  }

  return <Outlet />;
}

/**
 * Prevents authenticated users from landing back on /login or /register unnecessarily,
 * honoring saved post-login destinations without redirect loops.
 */
export function PublicOnlyRoute() {
  const { status } = useAuth();
  const location = useLocation();

  if (status === "loading") {
    return (
      <div className="auth-boot-screen">
        <LoadingState message="Checking authentication..." />
      </div>
    );
  }

  if (status === "authenticated") {
    const target = sanitizeReturnTo(location.state?.from, "/dashboard");
    return <Navigate to={target} replace />;
  }

  return <Outlet />;
}
