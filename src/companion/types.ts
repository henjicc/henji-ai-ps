export interface MyGoBridge {
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
  on<T = unknown>(event: string, listener: (payload: T) => void): () => void;
  window?: {
    close?: () => void;
    minimize?: () => void;
  };
}

export interface DesktopBridgeStatus {
  connected: boolean;
  psVersion?: string;
  bridgeVersion?: string;
  bridgeOutdated?: boolean;
  displaced?: boolean;
  error?: string;
  theme?: "darkest" | "dark" | "medium" | "light";
  locale?: string;
  dockEdge?: "" | "left" | "right";
  collapsed?: boolean;
}

export interface DesktopLayerState {
  id: number;
  itemIndex?: number;
  name: string;
  kind: string;
  visible: boolean;
  opacity: number;
  blendMode?: string;
  hasUserMask?: boolean;
  hasVectorMask?: boolean;
  isBackgroundLayer?: boolean;
  isArtboard?: boolean;
  bounds: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  artboardBounds?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  layers?: DesktopLayerState[];
}

export interface DesktopDocumentState {
  id: number;
  title: string;
  name: string;
  width: number;
  height: number;
  resolution: number;
  depth: number;
  mode: string;
  colorProfileName?: string;
  path?: string;
  selection?: [number, number, number, number] | null;
  activeLayerIds: number[];
  historyCount?: number;
  activeHistoryIndex?: number;
  layers: DesktopLayerState[];
}

export interface DesktopPSFullState {
  version: string;
  theme?: "darkest" | "dark" | "medium" | "light";
  locale?: string;
  currentToolId?: string;
  foregroundColor?: { red: number; green: number; blue: number };
  activeDocumentId: number | null;
  documents: DesktopDocumentState[];
}

export interface DesktopPrefSyncDiff {
  changed: boolean;
  set?: Record<string, string>;
  removed?: string[];
  invalidatedSecrets?: string[];
}

export interface DesktopInitInfo {
  platform: string;
  arch: string;
  locale: string;
  homeDir: string;
  dataDir: string;
  tempDir: string;
  sharedInstallerDir: string;
  prefs: Record<string, string>;
  proxyBaseUrl: string;
  proxyToken: string;
  bridgeStatus: DesktopBridgeStatus;
  psState?: DesktopPSFullState | null;
}

export interface DesktopFsEntryInfo {
  name: string;
  nativePath: string;
  isFile: boolean;
  isFolder: boolean;
  size: number;
}

export interface DesktopCapturePixelsResponse {
  width: number;
  height: number;
  components: number;
  sourceBounds: { left: number; top: number; right: number; bottom: number };
  dataBase64: string;
  hasSelection: boolean;
}

export interface DesktopLayerThumbnailsRequest {
  documentId?: number;
  maxEdge?: number;
  maxCount?: number;
  compEdge?: number;
}

export interface DesktopLayerThumbnailItem {
  layerId: number;
  width: number;
  height: number;
  bounds: { left: number; top: number; right: number; bottom: number };
  visible: boolean;
  dataUrl?: string;
  dataBase64?: string;
  components?: number;
}

export interface DesktopLayerThumbnailsResponse {
  supported: boolean;
  docWidth: number;
  docHeight: number;
  composite?: DesktopLayerThumbnailItem;
  layers: DesktopLayerThumbnailItem[];
}

export interface DesktopExportLayerDataUrlRequest {
  documentId: number;
  layerId: number;
  maxEdge?: number;
}

export interface DesktopExportArtboardDataUrlRequest {
  documentId: number;
  bounds: { left: number; top: number; right: number; bottom: number };
  targetWidth: number;
  targetHeight: number;
}

export interface DesktopExportDataUrlResponse {
  dataUrl: string;
  width: number;
  height: number;
}

export interface DesktopPlaceCompoundRequest {
  documentId: number;
  imageBase64?: string;
  imageBytes?: Uint8Array;
  imagePath?: string;
  extension?: string;
  bounds: [number, number, number, number];
  fitMode?: "exact" | "contain" | "cover";
  layerName?: string;
  layerColor?: string;
  historyName?: string;
  maskMode?: "auto" | "selection" | "hidden" | "none";
  feather?: number;
  maskBase64?: string;
  maskBytes?: Uint8Array;
  maskWidth?: number;
  maskHeight?: number;
  maskBounds?: [number, number, number, number];
  expandPixels?: number;
  contractPixels?: number;
  replaceLayerId?: number;
  artboardId?: number;
  clearSelection?: boolean;
  restorePreviousDoc?: boolean;
}

export interface DesktopPlaceLayerStackItem {
  name: string;
  localAssetFile?: string;
  imageUrl?: string;
  imagePath?: string;
  imageBase64?: string;
  extension?: string;
  bounds: [number, number, number, number];
  fitMode?: "exact" | "contain" | "cover";
  expectedNativeWidth?: number;
  expectedNativeHeight?: number;
  blendMode?: string;
  opacity?: number;
  visible?: boolean;
  maskBase64?: string;
  maskWidth?: number;
  maskHeight?: number;
  maskBounds?: [number, number, number, number];
}

export interface DesktopPlaceLayerStackRequest {
  documentId: number;
  groupName: string;
  checkDocSize?: boolean;
  expectedDocWidth?: number;
  expectedDocHeight?: number;
  artboardId?: number;
  allowedHttpOrigins?: string[];
  layers: DesktopPlaceLayerStackItem[];
}

export interface DesktopPlaceLayerStackResult {
  groupId: number;
  count: number;
  prepareMs?: number;
  psMs?: number;
  state?: DesktopPSFullState | null;
}

export interface DesktopPsEventPayload {
  event: string;
  descriptor?: Record<string, unknown>;
  state?: DesktopPSFullState | null;
}
