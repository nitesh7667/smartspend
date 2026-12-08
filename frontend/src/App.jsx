import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AuthProvider } from "./auth/AuthContext.jsx";
import { ProtectedRoute, PublicOnlyRoute } from "./components/auth/RouteGuards.jsx";
import { AppLayout } from "./components/layout/AppLayout.jsx";
import { DashboardPage } from "./pages/DashboardPage.jsx";
import { UploadStatementsPage } from "./pages/UploadStatementsPage.jsx";
import { TransactionTrackerPage } from "./pages/TransactionTrackerPage.jsx";
import { ReconciliationPage } from "./pages/ReconciliationPage.jsx";
import { CategoriesRulesPage } from "./pages/CategoriesRulesPage.jsx";
import { AccountsPage } from "./pages/AccountsPage.jsx";
import { ReviewQueuePage } from "./pages/ReviewQueuePage.jsx";
import { AccountPage } from "./pages/AccountPage.jsx";
import { LoginPage } from "./pages/auth/LoginPage.jsx";
import { RegisterPage } from "./pages/auth/RegisterPage.jsx";
import { ForgotPasswordPage } from "./pages/auth/ForgotPasswordPage.jsx";
import { ResetPasswordPage } from "./pages/auth/ResetPasswordPage.jsx";
import { VerifyEmailPage } from "./pages/auth/VerifyEmailPage.jsx";
import { OAuthCallbackPage } from "./pages/auth/OAuthCallbackPage.jsx";

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route element={<PublicOnlyRoute />}>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/register" element={<RegisterPage />} />
          </Route>

          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/verify-email" element={<VerifyEmailPage />} />
          <Route path="/oauth/callback" element={<OAuthCallbackPage />} />

          <Route element={<ProtectedRoute />}>
            <Route element={<AppLayout />}>
              <Route path="/" element={<Navigate to="/dashboard" replace />} />
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/uploads" element={<UploadStatementsPage />} />
              <Route path="/transactions" element={<TransactionTrackerPage />} />
              <Route path="/reconciliation" element={<ReconciliationPage />} />
              <Route path="/categories" element={<CategoriesRulesPage />} />
              <Route path="/accounts" element={<AccountsPage />} />
              <Route path="/review" element={<ReviewQueuePage />} />
              <Route path="/account" element={<AccountPage />} />
              <Route path="*" element={<Navigate to="/dashboard" replace />} />
            </Route>
          </Route>
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}
