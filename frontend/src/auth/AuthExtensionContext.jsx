import { createContext, useContext, useMemo } from "react";

/**
 * Non-intrusive AuthExtensionContext.
 *
 * Authentication is intentionally out of scope for Phase 8B, so this provider
 * defaults to anonymous single-workspace mode while offering clean extension
 * hooks (`getAuthHeaders`, `isAuthenticated`, `currentUser`) for future auth wiring.
 */
const AuthExtensionContext = createContext({
  isAuthEnabled: false,
  isAuthenticated: true,
  currentUser: null,
  getAuthHeaders: () => ({}),
});

export function AuthExtensionProvider({ children, authAdapter = null }) {
  const value = useMemo(() => {
    if (!authAdapter) {
      return {
        isAuthEnabled: false,
        isAuthenticated: true,
        currentUser: null,
        getAuthHeaders: () => ({}),
      };
    }
    return {
      isAuthEnabled: Boolean(authAdapter.isAuthEnabled),
      isAuthenticated: Boolean(authAdapter.isAuthenticated),
      currentUser: authAdapter.currentUser ?? null,
      getAuthHeaders: authAdapter.getAuthHeaders ?? (() => ({})),
    };
  }, [authAdapter]);

  return (
    <AuthExtensionContext.Provider value={value}>
      {children}
    </AuthExtensionContext.Provider>
  );
}

export function useAuthExtension() {
  return useContext(AuthExtensionContext);
}
