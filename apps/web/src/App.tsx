import BackendGate from "./components/layout/BackendGate";
import { lazy, Suspense } from "react";
import { Link, Route, Routes, useLocation } from "react-router-dom";
import SiteHeader from "./components/layout/SiteHeader";
const Workspace = lazy(() => import("./features/workspace/Workspace"));
import EventCatalogue from "./features/catalogue/EventCatalogue";
const EventDetails = lazy(() => import("./features/catalogue/EventDetails"));
const CheckoutPage = lazy(() => import("./features/checkout/CheckoutPage"));
const MyTickets = lazy(() => import("./features/tickets/MyTickets"));
const ResaleCatalogue = lazy(
  () => import("./features/resaleCatalogue/ResaleCatalogue"),
);
const ResaleListingDetail = lazy(
  () => import("./features/resaleCatalogue/ResaleListingDetail"),
);
const ResaleCheckoutPage = lazy(
  () => import("./features/resaleCheckout/ResaleCheckoutPage"),
);
const StaffAdmission = lazy(
  () => import("./features/staffAdmission/StaffAdmission"),
);
import "./App.css";

export default function App() {
  const { pathname } = useLocation();
  return (
    <div className="pt-app">
      <SiteHeader />
      <div id="main-content" className="pt-page" tabIndex={-1}>
        <BackendGate>
          <Suspense
            key={pathname}
            fallback={
              <main className="pt-surface" role="status">
                Loading page…
              </main>
            }
          >
            <Routes>
              <Route path="/" element={<EventCatalogue />} />
              <Route path="/catalogue" element={<EventCatalogue />} />
              <Route path="/catalogue/:eventId" element={<EventDetails />} />
              <Route path="/workspace" element={<Workspace />} />
              <Route path="/checkout" element={<CheckoutPage />} />
              <Route path="/my-tickets" element={<MyTickets />} />
              <Route path="/resale" element={<ResaleCatalogue />} />
              <Route
                path="/resale/:listingId"
                element={<ResaleListingDetail />}
              />
              <Route
                path="/resale/:listingId/checkout"
                element={<ResaleCheckoutPage />}
              />
              <Route path="/staff/admission" element={<StaffAdmission />} />
              <Route
                path="*"
                element={
                  <main className="pt-empty-page">
                    <h1>Page not found</h1>
                    <p>This page does not exist.</p>
                    <Link className="pt-link-button" to="/catalogue">
                      Explore events
                    </Link>
                  </main>
                }
              />
            </Routes>
          </Suspense>
        </BackendGate>
      </div>
      <footer className="pt-site-footer">
        <span>ProleTicket</span>
        <span>Test networks · Simulated payments only</span>
      </footer>
    </div>
  );
}
