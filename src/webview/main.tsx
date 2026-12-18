import "./styles/ps-theme.css";
import React, { Component, type ErrorInfo, type ReactNode } from "react";
import ReactDOM from "react-dom/client";
import { t } from "../i18n";
import { initWebViewBridge } from "../webview-bridge/client";
import type { PanelId } from "../webview-bridge/protocol";
import { PsButton } from "./components/ui";
import { AiGenApp } from "./panels/AiGenApp";
import { TaskCenterApp } from "./panels/TaskCenterApp";

class WebViewErrorBoundary extends Component<
  { children: ReactNode; panel: PanelId },
  { failed: boolean; diagnostic: string }
> {
  state = { failed: false, diagnostic: "" };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const diagnostic = `${this.props.panel}: ${error?.message || String(error)}\n${info.componentStack || ""}`.trim();
    console.error("[WebViewPanel]", diagnostic);
    this.setState({ diagnostic });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="ps-shell">
        <div className="ps-panel-body" role="alert">
          <div className="ps-label ps-label-strong">{t("panel_error_title")}</div>
          <p className="ps-hint">{t("panel_error_hint")}</p>
          <div>
            <PsButton
              variant="primary"
              onClick={() => this.setState({ failed: false, diagnostic: "" })}
            >
              {t("panel_error_retry")}
            </PsButton>
          </div>
          <pre
            className="ps-hint"
            style={{ whiteSpace: "pre-wrap", userSelect: "text" }}
          >
            {this.state.diagnostic}
          </pre>
        </div>
      </div>
    );
  }
}

const panelId: PanelId =
  window.__HENJI_PANEL__ === "task-center-panel"
    ? "task-center-panel"
    : "ai-gen-panel";

initWebViewBridge(panelId);

const rootEl = document.getElementById("webview-root");
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <WebViewErrorBoundary panel={panelId}>
        {panelId === "task-center-panel" ? <TaskCenterApp /> : <AiGenApp />}
      </WebViewErrorBoundary>
    </React.StrictMode>,
  );
}
