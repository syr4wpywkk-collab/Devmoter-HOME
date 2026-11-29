import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DecideApp } from "./features/decide/DecideApp.tsx";
import "./styles/tokens.css";
import "./styles/decide.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DecideApp />
  </StrictMode>,
);
