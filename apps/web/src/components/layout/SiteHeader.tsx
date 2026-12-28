import { frontendNetwork } from "../../config/network";
import { Link, useLocation } from "react-router-dom";

const navigation = [
  { to: "/catalogue", label: "Explore events" },
  { to: "/resale", label: "Resale tickets" },
  { to: "/my-tickets", label: "My tickets" },
  { to: "/checkout", label: "My orders" },
  { to: "/workspace", label: "My workspace" },
  { to: "/staff/admission", label: "Venue admission" },
] as const;

export default function SiteHeader() {
  const { pathname } = useLocation();
  return (
    <header className="pt-site-header">
      <a className="pt-skip-link" href="#main-content">
        Skip to content
      </a>
      <div className="pt-site-top">
        <Link className="pt-brand" to="/catalogue" aria-label="ProleTicket home">
          <span className="pt-brand-mark" aria-hidden="true">
            P
          </span>
          <span>
            Prole<span className="pt-brand-accent">Ticket</span>
          </span>
        </Link>
        <span className="pt-environment">
          <span aria-hidden="true" /> {frontendNetwork.label} · {frontendNetwork.chainId}
        </span>
      </div>
      <nav className="pt-site-nav" aria-label="Main navigation">
        {navigation.map(({ to, label }) => {
          const active =
            pathname === to || pathname.startsWith(to + "/") || (to === "/catalogue" && pathname === "/");
          return (
            <Link
              key={to}
              to={to}
              aria-current={active ? "page" : undefined}
              className={active ? "pt-nav-active" : undefined}
            >
              {label}
            </Link>
          );
        })}
      </nav>
    </header>
  );
}
