import { navigate } from "../lib/route";

export function Welcome() {
  return (
    <main className="screen">
      <h1>Porchlight</h1>
      <p className="lede">See which of your friends are around, right from the menu bar.</p>
      <div className="card privacy-card">
        <p>Friends see: online/idle/offline, the app in front, how long you've been idle.</p>
        <p>Never: window titles, what you type, your screen. Nothing is stored about what you did.</p>
      </div>
      <button className="primary" onClick={() => navigate("#/server")}>
        Get started
      </button>
    </main>
  );
}
