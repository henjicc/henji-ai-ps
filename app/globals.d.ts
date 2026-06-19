/// <reference types="vite/client" />

import type React from "react";

// JSX typings for UXP native Spectrum widgets used as intrinsic elements.
// React 19 scopes IntrinsicElements under the `react` module's JSX namespace,
// so augmentation targets `declare module "react"` (not global JSX).
//
// UXP's `sp-*` widgets are provided by the host runtime (not the npm Spectrum
// Web Components), and carry many non-standard attributes, so we model them
// permissively: standard HTML attributes plus an open attribute bag.
type SpElement = React.DetailedHTMLProps<
  React.HTMLAttributes<HTMLElement> & Record<string, unknown>,
  HTMLElement
>;

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "uxp-panel": React.DetailedHTMLProps<
        React.HTMLAttributes<HTMLElement> & { panelid?: string },
        HTMLElement
      >;
      "sp-action-button": SpElement;
      "sp-body": SpElement;
      "sp-button": SpElement;
      "sp-checkbox": SpElement;
      "sp-detail": SpElement;
      "sp-divider": SpElement;
      "sp-heading": SpElement;
      "sp-label": SpElement;
      "sp-menu": SpElement;
      "sp-menu-item": SpElement;
      "sp-picker": SpElement;
      "sp-slider": SpElement;
      "sp-switch": SpElement;
      "sp-tab": SpElement;
      "sp-tabs": SpElement;
      "sp-textarea": SpElement;
      "sp-textfield": SpElement;
    }
  }
}
