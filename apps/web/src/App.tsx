
import WalletConnection from "./components/WalletConnection";
import Authentication from "./components/Authentication";

function App() {
  return (
    <main>
      <header>
        <h1>ProleTicket</h1>

        <p>
          Blockchain-based venue ticketing system
        </p>

        <p>
          Development prototype — Test networks only
        </p>
      </header>

      <hr />

      <WalletConnection />

      <hr />

      <Authentication />
    </main>
  );
}

export default App;

