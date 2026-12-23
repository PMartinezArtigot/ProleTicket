import WalletConnection from "../../components/WalletConnection";
import Authentication from "../../components/Authentication";
import "./workspace.css";

export default function Workspace() {
  return (
    <main className="pt-workspace">
      <header className="pt-page-heading">
        <div>
          <h1>My workspace</h1>
          <p>Connect your wallet, sign in and manage your account and assigned tools.</p>
        </div>
      </header>
      <WalletConnection />
      <Authentication />
    </main>
  );
}
