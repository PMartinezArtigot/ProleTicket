import { Link, Route, Routes } from "react-router-dom";

import WalletConnection from "./components/WalletConnection";
import Authentication from "./components/Authentication";

import EventCatalogue from "./features/catalogue/EventCatalogue";
import EventDetails from "./features/catalogue/EventDetails";
import CheckoutPage from "./features/checkout/CheckoutPage";
import MyTickets from "./features/tickets/MyTickets";

import "./App.css";

function Workspace() {
    return (
        <main>
            <h1>ProleTicket</h1>

            <p>Blockchain-based venue ticketing system</p>

            <p>Development prototype — Test networks only</p>

            <WalletConnection />

            <Authentication />
        </main>
    );
}

export default function App() {
    return (
        <>
            <nav
                style={{
                    display: "flex",
                    gap: "1rem",
                    padding: "1rem"
                }}
            >
                <Link to="/catalogue">
                    Explore events
                </Link>

                <Link to="/workspace">
                    My workspace
                </Link>
                <Link to="/checkout">
                     My orders
                </Link>
                <Link to="/my-tickets">
                     My tickets
                </Link>
            </nav>

            <Routes>
                <Route path="/" element={<EventCatalogue />} />

                <Route
                    path="/catalogue"
                    element={<EventCatalogue />}
                />

                <Route
                    path="/catalogue/:eventId"
                    element={<EventDetails />}
                />

                <Route
                    path="/workspace"
                    element={<Workspace />}
                />

                <Route
                    path="*"
                    element={<p>Page not found.</p>}
                />
                <Route
                    path="/checkout"
                    element={<CheckoutPage />}
                />
                <Route
                    path="/my-tickets"
                element={<MyTickets />}
/>
            </Routes>
        </>
    );
}