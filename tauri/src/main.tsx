import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "motion/react";
import { AnimateUIProvider } from "@animate-ui/react/provider";
import "./index.css";
import App from "./App";
import { TooltipProvider } from "@/components/ui/tooltip";
import { mode } from "@/lib/platform";
import { WebGate } from "@/components/WebGate";

const mq = window.matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () =>
  document.documentElement.classList.toggle("dark", mq.matches);
applyTheme();
mq.addEventListener("change", applyTheme);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <AnimateUIProvider reducedMotion="user">
        <TooltipProvider delayDuration={300}>
          {mode === "web" ? (
            <WebGate>
              <App />
            </WebGate>
          ) : (
            <App />
          )}
        </TooltipProvider>
      </AnimateUIProvider>
    </MotionConfig>
  </StrictMode>
);
