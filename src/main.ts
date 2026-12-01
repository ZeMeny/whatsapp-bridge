import { join } from "node:path";
import { Bridge } from "./bridge.js";
import { loadConfig, runtimePaths } from "./config/load.js";
import { createBridgeLogger } from "./log.js";
import { BaileysWhatsAppClient } from "./sessions/baileys.js";

/**
 * Process entry. A real WhatsApp socket is opened only when WAB_ALLOW_REAL_SOCKET=1.
 * Tests and CI do not set that variable.
 */
const dataDir = process.env.WAB_DATA_DIR;
if (!dataDir) {
  console.error("WAB_DATA_DIR is required");
  process.exit(1);
}
const allowRealSocket = process.env.WAB_ALLOW_REAL_SOCKET === "1";
const config = loadConfig(dataDir);
const paths = runtimePaths(dataDir, config.account.session_dir);

const logger = await createBridgeLogger(join(dataDir, "logs"));
const client = new BaileysWhatsAppClient({
  authDir: paths.authDir,
  qrPngPath: paths.qrPngPath,
  allowRealSocket,
  ...(config.account.wa_version ? { waVersion: config.account.wa_version } : {}),
  logger: {
    info(obj) {
      logger.info(obj);
    },
    warn(obj) {
      logger.warn(obj);
    },
  },
});
const bridge = await Bridge.start({
  dataDir,
  client,
  version: "0.1.0",
  logger: {
    info(obj) {
      logger.info(obj);
    },
    warn(obj) {
      logger.warn(obj);
    },
  },
});
await bridge.sweepMedia();
const day = 24 * 60 * 60 * 1000;
setInterval(() => {
  void bridge.sweepMedia();
}, day);

process.on("SIGTERM", () => {
  void bridge.close().then(() => process.exit(0));
});
