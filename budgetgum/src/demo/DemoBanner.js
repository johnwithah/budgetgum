import { resetDemo } from "./mockApi";

// A slim bar above the app so nobody mistakes the demo for a real account.
export default function DemoBanner() {
  return (
    <div style={{
      background: "#c5f135", color: "#000", fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif",
      fontSize: 13, lineHeight: 1.3, padding: "calc(env(safe-area-inset-top) + 8px) 16px 8px",
      display: "flex", alignItems: "center", justifyContent: "center", gap: 12, flexWrap: "wrap", textAlign: "center",
    }}>
      <span><b>Demo</b> · sample data, no real bank</span>
      <button
        onClick={() => { resetDemo(); window.location.reload(); }}
        style={{ background: "#000", color: "#fff", border: "none", borderRadius: 8, padding: "5px 11px",
                 fontSize: 12.5, fontWeight: 600, fontFamily: "inherit", cursor: "pointer" }}>
        Reset demo
      </button>
    </div>
  );
}
