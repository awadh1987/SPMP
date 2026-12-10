import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "public");
const DIST_DIR = path.join(__dirname, "dist");

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT || 3000);
  const HOST = process.env.HOST || "0.0.0.0";

  app.use("/static", express.static(PUBLIC_DIR));

  const isProd = process.env.NODE_ENV === "production" && fs.existsSync(path.join(DIST_DIR, "index.html"));

  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(DIST_DIR));
    app.use((req, res, next) => {
      if (req.method === "GET") {
        res.sendFile(path.join(DIST_DIR, "index.html"));
        return;
      }
      next();
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`SPMP preview server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start SPMP preview server:", err);
  process.exit(1);
});
