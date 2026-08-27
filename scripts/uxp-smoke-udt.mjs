import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";

import WebSocket from "ws";

const projectRoot = resolve(import.meta.dirname, "..");
const outputRoot = resolve(projectRoot, ".uxp-smoke");
const pluginFolder = resolve(outputRoot, "dist");
const udtSessionPath = resolve(outputRoot, "udt-session.json");
const UDT_URL = "ws://127.0.0.1:14001/socket/cli";

function isPhotoshop(app) {
  const info = app?.app ?? {};
  return /photoshop|phsp|^ps$/i.test(
    `${info.appId ?? ""} ${info.appName ?? ""}`,
  );
}

async function connectToPhotoshop(timeoutMs = 30_000) {
  return await new Promise((resolvePromise, reject) => {
    const socket = new WebSocket(UDT_URL);
    const apps = [];
    let complete = false;
    const timer = setTimeout(() => {
      socket.close();
      reject(
        new Error("UDT has no connected Photoshop runtime within 30 seconds"),
      );
    }, timeoutMs);
    const finish = () => {
      const photoshop = apps.find(isPhotoshop);
      if (!complete || !photoshop) return;
      clearTimeout(timer);
      resolvePromise({ socket, photoshop });
    };
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.command === "didAddRuntimeClient") apps.push(message);
      if (message.command === "didCompleteConnection") complete = true;
      finish();
    });
  });
}

function proxy(socket, clientId, message, requestId) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error("UDT proxy request timed out")),
      10_000,
    );
    const onMessage = (raw) => {
      const reply = JSON.parse(String(raw));
      if (reply.requestId !== requestId) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      if (reply.error) reject(new Error(JSON.stringify(reply)));
      else resolvePromise(reply);
    };
    socket.on("message", onMessage);
    socket.send(
      JSON.stringify({ command: "proxy", clientId, message, requestId }),
    );
  });
}

async function load() {
  const manifest = JSON.parse(
    await readFile(resolve(pluginFolder, "manifest.json"), "utf8"),
  );
  const { socket, photoshop } = await connectToPhotoshop();
  try {
    const provider = { type: "disk", path: pluginFolder };
    await proxy(
      socket,
      photoshop.id,
      {
        command: "Plugin",
        action: "validate",
        params: { provider },
        manifest,
      },
      8501,
    );
    const reply = await proxy(
      socket,
      photoshop.id,
      {
        command: "Plugin",
        action: "load",
        params: { provider },
        breakOnStart: false,
        isPlaygroundPlugin: false,
      },
      8502,
    );
    if (!reply.pluginSessionId)
      throw new Error("UDT load reply has no pluginSessionId");
    await writeFile(
      udtSessionPath,
      `${JSON.stringify(
        {
          pluginSessionId: reply.pluginSessionId,
          app: photoshop.app,
          loadedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    process.stdout.write(
      `UXP smoke plugin loaded in ${photoshop.app.appName}.\n`,
    );
  } finally {
    socket.close();
  }
}

async function reload() {
  const saved = JSON.parse(await readFile(udtSessionPath, "utf8"));
  const { socket, photoshop } = await connectToPhotoshop();
  try {
    await proxy(
      socket,
      photoshop.id,
      {
        command: "Plugin",
        action: "reload",
        pluginSessionId: saved.pluginSessionId,
      },
      8503,
    );
    process.stdout.write(
      `UXP smoke plugin reloaded in ${photoshop.app.appName}.\n`,
    );
  } finally {
    socket.close();
  }
}

const action = process.argv[2] ?? "load";
if (action === "load") await load();
else if (action === "reload") await reload();
else throw new Error(`Unknown UDT smoke action: ${action}`);
