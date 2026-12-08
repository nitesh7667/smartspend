import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  changeAccountPassword,
  fetchCurrentUser,
  getAuthProviders,
  loginAccount,
  logoutAccount,
  refreshAuthSession,
  registerAccount,
  confirmPasswordReset,
  requestPasswordReset,
  verifyEmailToken,
} from "../api/auth.api.js";
import {
  clearApiRefreshLock,
  setApiAuthHeaderProvider,
  setApiAuthLifecycle,
} from "../api/client.js";
import { AuthExtensionProvider } from "./AuthExtensionContext.jsx";

const AuthContext = createContext(null);

// Module-level StrictMode-safe in-flight boot lock prevents double rotating-refresh calls on dev mount
let bootSessionPromise = null;

async function runBootSessionHydration() {
  if (!bootSessionPromise) {
    bootSessionPromise = (async () => {
      const refreshed = await refreshAuthSession();
      const token = refreshed?.accessToken;
      if (!token) {
        return null;
      }
      const me = await fetchCurrentUser(token);
      return {
        accessToken: token,
        user: me?.user || refreshed.user || null,
      };
    })().finally(() => {
      bootSessionPromise = null;
    });
  }
  return bootSessionPromise;
}

export function AuthProvider({ children }) {
  const [status, setStatus] = useState("loading"); // "loading" | "authenticated" | "unauthenticated"
  const [user, setUser] = useState(null);
  const [providers, setProviders] = useState({
    emailPassword: true,
    google: false,
    emailVerification: false,
  });
  const [sessionNotice, setSessionNotice] = useState("");
  const accessTokenRef = useRef(null);

  const getAuthHeaders = useCallback(() => {
    const token = accessTokenRef.current;
    return token ? { Authorization: `Bearer ${token}` } : {};
  }, []);

  const clearSessionState = useCallback((noticeMessage = "") => {
    accessTokenRef.current = null;
    clearApiRefreshLock();
    setUser(null);
    setStatus("unauthenticated");
    if (noticeMessage) {
      setSessionNotice(noticeMessage);
    }
  }, []);

  const refreshAccessToken = useCallback(async () => {
    const refreshed = await refreshAuthSession();
    const token = refreshed?.accessToken || null;
    if (!token) {
      clearSessionState("Your session has expired. Please sign in again.");
      return null;
    }
    accessTokenRef.current = token;
    if (refreshed.user) {
      setUser((prev) => ({ ...(prev || {}), ...refreshed.user }));
    }
    setStatus("authenticated");
    return token;
  }, [clearSessionState]);

  const handleSessionExpired = useCallback(async () => {
    clearSessionState("Your session expired or was revoked. Please sign in again.");
  }, [clearSessionState]);

  // Bind API header & single-flight 401 retry handlers synchronously before children run effects
  setApiAuthHeaderProvider(getAuthHeaders);
  setApiAuthLifecycle({
    refreshAccessToken,
    onSessionExpired: handleSessionExpired,
  });

  const restoreSession = useCallback(async () => {
    try {
      const hydrated = await runBootSessionHydration();
      if (!hydrated?.accessToken || !hydrated?.user) {
        clearSessionState();
        return null;
      }
      accessTokenRef.current = hydrated.accessToken;
      setUser(hydrated.user);
      setStatus("authenticated");
      setSessionNotice("");
      return hydrated.user;
    } catch {
      clearSessionState();
      return null;
    }
  }, [clearSessionState]);

  useEffect(() => {
    let active = true;

    getAuthProviders()
      .then((res) => {
        if (active && res) {
          setProviders({
            emailPassword: Boolean(res.emailPassword ?? true),
            google: Boolean(res.google),
            emailVerification: Boolean(res.emailVerification),
          });
        }
      })
      .catch(() => {});

    restoreSession();

    return () => {
      active = false;
    };
  }, [restoreSession]);

  const applyAuthenticatedSession = useCallback(async (accessToken, fallbackUser) => {
    accessTokenRef.current = accessToken;
    setSessionNotice("");
    try {
      const me = await fetchCurrentUser(accessToken);
      const nextUser = me?.user || fallbackUser;
      setUser(nextUser);
      setStatus("authenticated");
      return nextUser;
    } catch {
      setUser(fallbackUser);
      setStatus("authenticated");
      return fallbackUser;
    }
  }, []);

  const login = useCallback(
    async ({ email, password, rememberMe = false }) => {
      const data = await loginAccount({ email, password, rememberMe });
      return applyAuthenticatedSession(data.accessToken, data.user);
    },
    [applyAuthenticatedSession]
  );

  const register = useCallback(
    async ({ name, email, password, defaultCurrency = "INR" }) => {
      const data = await registerAccount({ name, email, password, defaultCurrency });
      const hydratedUser = await applyAuthenticatedSession(data.accessToken, data.user);
      return {
        user: hydratedUser,
        emailVerificationRequired: Boolean(data.emailVerificationRequired),
      };
    },
    [applyAuthenticatedSession]
  );

  const logout = useCallback(async () => {
    try {
      await logoutAccount();
    } catch {
      // Clear client session state even if network logout call fails
    } finally {
      clearSessionState("");
    }
  }, [clearSessionState]);

  const changePassword = useCallback(
    async ({ currentPassword, newPassword }) => {
      const result = await changeAccountPassword({ currentPassword, newPassword });
      // Backend revokes all refresh tokens on password change; require clean re-authentication
      clearSessionState("Password changed. All active sessions were revoked—please sign in again.");
      return result;
    },
    [clearSessionState]
  );

  const verifyEmail = useCallback(
    async (token) => {
      const result = await verifyEmailToken(token);
      if (accessTokenRef.current) {
        try {
          const me = await fetchCurrentUser(accessTokenRef.current);
          if (me?.user) setUser(me.user);
        } catch {
          // Ignore refresh error here; user can inspect status cleanly
        }
      }
      return result;
    },
    []
  );

  const value = useMemo(
    () => ({
      status,
      isLoading: status === "loading",
      isAuthenticated: status === "authenticated",
      user,
      providers,
      sessionNotice,
      clearSessionNotice: () => setSessionNotice(""),
      login,
      register,
      logout,
      restoreSession,
      refreshAccessToken,
      changePassword,
      forgotPassword: requestPasswordReset,
      resetPassword: confirmPasswordReset,
      verifyEmail,
      getAuthHeaders,
    }),
    [
      status,
      user,
      providers,
      sessionNotice,
      login,
      register,
      logout,
      restoreSession,
      refreshAccessToken,
      changePassword,
      verifyEmail,
      getAuthHeaders,
    ]
  );

  const extensionAdapter = useMemo(
    () => ({
      isAuthEnabled: true,
      isAuthenticated: status === "authenticated",
      currentUser: user,
      getAuthHeaders,
    }),
    [status, user, getAuthHeaders]
  );

  return (
    <AuthContext.Provider value={value}>
      <AuthExtensionProvider authAdapter={extensionAdapter}>
        {children}
      </AuthExtensionProvider>
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside <AuthProvider>.");
  }
  return ctx;
}
