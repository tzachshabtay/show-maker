import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ProviderStatusProvider } from "./state/providers";
import { WorkspaceProvider } from "./state/workspace";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ProviderStatusProvider>
      <WorkspaceProvider>
        <App />
      </WorkspaceProvider>
    </ProviderStatusProvider>
  </StrictMode>,
);
