import "@fontsource-variable/manrope";
import "./style.css";
import { connect } from "./auth";
import { features } from "./features";
import { renderShell } from "./shell";
import { describe, renderError, renderSplash } from "./ui";

async function boot(): Promise<void> {
  try {
    renderSplash("Connecting to Discord…");
    const session = await connect();
    renderShell(session, features);
  } catch (err) {
    console.error("Activity failed to start", err);
    // A reload, not another boot(): the SDK handshake only runs once per page.
    renderError(describe(err), undefined, () => location.reload());
  }
}

boot();
