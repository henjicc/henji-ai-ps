import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "../i18n";
import { sanitizeLogValue } from "../infrastructure/ai-sdk/logger";

/** Each portal has its own boundary so a failed panel can be remounted independently. */
export class PanelErrorBoundary extends Component<
  { children: ReactNode; panel: string },
  { failed: boolean; diagnostic: string }
> {
  state = { failed: false, diagnostic: "" };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const diagnostic = JSON.stringify(
      sanitizeLogValue({
        panel: this.props.panel,
        error,
        componentStack: info.componentStack,
      }),
      null,
      2,
    );
    console.error("[Panel]", diagnostic);
    this.setState({ diagnostic });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section role="alert" style={{ padding: "16px", overflow: "auto" }}>
        <h3>{t("panel_error_title")}</h3>
        <p>{t("panel_error_hint")}</p>
        <sp-button
          onClick={() => this.setState({ failed: false, diagnostic: "" })}
        >
          {t("panel_error_retry")}
        </sp-button>
        <pre style={{ whiteSpace: "pre-wrap", userSelect: "text" }}>
          {this.state.diagnostic}
        </pre>
      </section>
    );
  }
}
