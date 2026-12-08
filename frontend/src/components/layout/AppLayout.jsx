import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeftRight,
  Building2,
  FileUp,
  LayoutDashboard,
  ListOrdered,
  LogOut,
  Menu,
  Tags,
  UserCheck,
  Wallet,
  X,
} from "lucide-react";
import { getSystemHealth } from "../../api/analytics.api.js";
import { useAuth } from "../../auth/AuthContext.jsx";

const NAV_ITEMS = [
  { to: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { to: "/uploads", label: "Upload & Statements", icon: FileUp },
  { to: "/transactions", label: "Transactions", icon: ListOrdered },
  { to: "/reconciliation", label: "Reconciliation", icon: ArrowLeftRight },
  { to: "/categories", label: "Categories & Rules", icon: Tags },
  { to: "/accounts", label: "Accounts", icon: Building2 },
  { to: "/review", label: "Review Queue", icon: AlertTriangle },
  { to: "/account", label: "Account Profile", icon: UserCheck },
];

const ROUTE_TITLES = {
  "/dashboard": "Analytics Dashboard",
  "/uploads": "Upload & Statements Pipeline",
  "/transactions": "Transaction Tracker & Exports",
  "/reconciliation": "Reconciliation & Deduplication",
  "/categories": "Categories & Rules Engine",
  "/accounts": "Accounts & Statement Assignment",
  "/review": "Review Queue",
  "/account": "Account & Security",
};

export function AppLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [health, setHealth] = useState(null);
  const location = useLocation();
  const navigate = useNavigate();
  const { user, logout } = useAuth();

  useEffect(() => {
    setSidebarOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    let active = true;
    getSystemHealth()
      .then((res) => {
        if (active) setHealth(res);
      })
      .catch(() => {
        if (active) setHealth({ status: "degraded" });
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleLogout() {
    await logout();
    navigate("/login", { replace: true });
  }

  const title = ROUTE_TITLES[location.pathname] || "SmartSpend";
  const dbStatus = health?.database?.status || health?.status || "checking";
  const displayName = user?.name || user?.email || "Account";

  return (
    <div className="app-shell">
      <div
        className={`sidebar-backdrop ${sidebarOpen ? "open" : ""}`}
        onClick={() => setSidebarOpen(false)}
      />

      <aside className={`sidebar ${sidebarOpen ? "open" : ""}`}>
        <div className="sidebar-brand">
          <div className="brand-mark">
            <span className="brand-icon">
              <Wallet size={18} />
            </span>
            <span>SmartSpend</span>
          </div>
          <button
            type="button"
            className="sidebar-close-btn"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close navigation"
          >
            <X size={18} />
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="Main navigation">
          {NAV_ITEMS.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}
            >
              <Icon size={16} />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div style={{ fontWeight: 600, color: "#e2e8f0", marginBottom: 4 }}>
            Deterministic Ledger
          </div>
          <div>
            Backend:{" "}
            <span style={{ color: dbStatus === "ok" || dbStatus === "connected" ? "#4ade80" : "#fbbf24" }}>
              {dbStatus}
            </span>
          </div>
          {user ? (
            <div className="sidebar-user-email" title={user.email}>
              {user.email}
            </div>
          ) : null}
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="mobile-menu-btn"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open navigation"
            >
              <Menu size={18} />
            </button>
            <h1 className="topbar-title">{title}</h1>
          </div>
          <div className="topbar-right">
            <span className="badge badge-neutral topbar-env-badge">Exact Decimal Accounting</span>
            <Link to="/account" className="topbar-user-pill" title={user?.email || "Account Profile"}>
              <UserCheck size={14} />
              <span className="topbar-user-label">{displayName}</span>
            </Link>
            <button
              type="button"
              className="btn btn-secondary btn-sm topbar-logout-btn"
              onClick={handleLogout}
              aria-label="Sign out"
            >
              <LogOut size={14} />
              <span className="topbar-logout-text">Sign out</span>
            </button>
          </div>
        </header>

        <main className="page-content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
