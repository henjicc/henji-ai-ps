import { photoshop, uxp } from "../globals";

// Centralized Photoshop / UXP host handles for the photoshop layer.
// All batchPlay descriptors and executeAsModal calls go through these.
export const app = photoshop.app;
export const core = photoshop.core;
export const action = photoshop.action;
export const constants = photoshop.constants;
export const imaging = photoshop.imaging;

export const fs = uxp.storage.localFileSystem;
export const formats = uxp.storage.formats;
